import { chooseSummaryTarget, lessonDisplayTitle } from './summary-select.js'
import { parseRichText } from './rich-text.js'
import { cleanCoverageNote, frameEvidenceLabel, vlmEvidenceLabel } from './coverage-view.js'
import { pointVerificationFlag, verificationView } from './verification-view.js'

const $ = (selector) => document.querySelector(selector)
const STAGES = [
  ['fetching', '读取视频资料'],
  ['transcribing', '识别课程讲解'],
  ['frames', '提取画面文字'],
  ['evidence', '整理证据'],
  ['summarizing', '生成知识总结'],
  ['verifying', '核验结论证据'],
  ['validating', '校验证据引用'],
  ['rendering', '生成 Word 文档'],
  ['completed', '完成'],
]

let appState = null
let note = null
let noteRequestId = 0
let selectedVideoId = null
let subjectFilter = 'all'
let intervalDirty = false
let pollBusy = false
let connected = false
let stoppedManually = false
let eventsSource = null
let reconnectTimer = null
let reconnectAttempts = 0
let lastStateContactAt = 0
let lastStreamContactAt = 0
let lastStreamAttemptAt = 0
let lastSyncAttemptAt = 0
let stateRequest = null
let stateStale = false
let liveDraft = null
let liveRenderSignature = ''
let toastTimer = null
let elapsedStart = null
let hashHandled = false
const openSections = new Map()
let renderedNote = null
let renderedNoteSignature = ''
let pendingDeleteId = null
let deleteBusy = false
let askHistory = []
let askPending = false
let askTurnSeq = 0
let graphInitialized = false
let graphStatusData = null
let graphData = null
let graphSelectedId = null
let graphDetail = null
let graphQuery = ''
let graphSubject = ''
let graphSubjects = []
let graphPollTimer = null
let graphBuildWasRunning = false
let graphBuildPending = false
const SVG_NS = 'http://www.w3.org/2000/svg'
let studyInitialized = false
let studyStatus = null
let studyQueue = []
let studyIndex = 0
let studyCurrent = null
let studyCurrentDetail = null
let studyAnswerShown = false
let studySessionActive = false
let studySessionStats = { reviewed: 0, ratings: { 1: 0, 2: 0, 3: 0, 4: 0 } }
let studyReviewBusy = false
let studyGenerateWasRunning = false
let studyPollTimer = null
let studyManageOpen = false
// 页面不把 SSE 当作唯一真相来源：一条连接可能被休眠、后台节流或半开 TCP 悄悄卡住。
// 正常情况下 SSE 仍是即时的；超过这个时间没有任何状态/心跳，就用普通 HTTP 补拉。
const STATE_STALE_MS = 10000

function closeEvents() {
  if (!eventsSource) return
  eventsSource.onopen = null
  eventsSource.onerror = null
  eventsSource.close()
  eventsSource = null
}

function el(tag, className = '', text = '') {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== '') node.textContent = text
  return node
}

function appendRichText(parent, markdown) {
  for (const block of parseRichText(markdown)) {
    if (block.type === 'paragraph') {
      parent.append(el('p', '', block.text))
    } else if (block.type === 'heading') {
      parent.append(el(block.level <= 2 ? 'h5' : 'h6', 'rich-heading', block.text))
    } else if (block.type === 'list') {
      const list = el(block.ordered ? 'ol' : 'ul', 'extension-list')
      for (const item of block.items || []) list.append(el('li', '', item))
      parent.append(list)
    } else if (block.type === 'code') {
      const pre = el('pre', 'rich-code')
      const code = el('code', '', block.text)
      if (block.language) code.dataset.language = block.language
      pre.append(code)
      parent.append(pre)
    } else if (block.type === 'quote') {
      parent.append(el('blockquote', '', block.text))
    } else if (block.type === 'table') {
      const wrap = el('div', 'rich-table-wrap')
      const table = el('table', 'rich-table')
      const head = el('thead')
      const headRow = el('tr')
      for (const item of block.headers || []) {
        const cell = el('th', '', item)
        cell.scope = 'col'
        headRow.append(cell)
      }
      head.append(headRow)
      const body = el('tbody')
      for (const row of block.rows || []) {
        const tr = el('tr')
        for (const item of row) tr.append(el('td', '', item))
        body.append(tr)
      }
      table.append(head, body)
      wrap.append(table)
      parent.append(wrap)
    }
  }
  return parent
}

function formatClock(ms) {
  if (!Number.isFinite(ms)) return '—'
  return new Date(ms).toLocaleTimeString('zh-CN', { hour12: false })
}

function shortDate(ms) {
  if (!Number.isFinite(ms)) return ''
  return new Date(ms).toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' })
}

function toast(message, error = false) {
  const node = $('#toast')
  node.textContent = message
  node.classList.toggle('is-error', error)
  node.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { node.hidden = true }, 3600)
}

async function api(path, { method = 'GET', body, timeoutMs = 0 } = {}) {
  const headers = { 'X-CourseTrace': '1' }
  const options = { method, headers, cache: 'no-store' }
  if (body !== undefined) { headers['Content-Type'] = 'application/json'; options.body = JSON.stringify(body) }
  let timer = null
  if (timeoutMs) {
    const controller = new AbortController()
    options.signal = controller.signal
    timer = setTimeout(() => controller.abort(), timeoutMs)
  }
  let response
  try {
    response = await fetch(path, options)
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('本地服务响应超时')
    throw error
  } finally {
    clearTimeout(timer)
  }
  let data = {}
  try { data = await response.json() } catch { /* give a useful generic error */ }
  if (!response.ok) throw new Error(data.error || `请求失败（${response.status}）`)
  return data
}

function refreshState() {
  if (stoppedManually) return Promise.resolve()
  if (stateRequest) return stateRequest
  lastSyncAttemptAt = Date.now()
  stateRequest = (async () => {
    let next
    try {
      next = await api('/api/state', { timeoutMs: 6000 })
    } catch {
      markDisconnected()
      stateRequest = null
      return
    }
    try {
      acceptState(next)
    } catch (error) {
      console.error('CourseTrace 状态渲染失败', error)
      toast('页面刷新遇到问题，正在自动重试', true)
    } finally {
      stateRequest = null
    }
  })()
  return stateRequest
}

function acceptState(next) {
  if (!next || typeof next !== 'object') return false
  const nextRevision = Number(next.stateRevision)
  const previousRevision = Number(appState?.stateRevision)
  // HTTP 补拉与 SSE 可能同时返回，丢弃先发后至的旧快照。
  if (Number.isFinite(nextRevision) && Number.isFinite(previousRevision) && nextRevision < previousRevision) return false
  const before = appState?.jobs?.[0]
  const after = next.jobs?.[0]
  const previousCurrent = appState?.observer?.current || {}
  if (after?.state === 'processing' && (before?.videoId !== after.videoId || before?.state !== 'processing')) selectedVideoId = null
  appState = next
  // 开始看另一个已识别过的视频时，让知识总结跟随当前视频，而不是留在上一篇笔记。
  const nextCurrent = next.observer?.current || {}
  const currentCourseChanged = nextCurrent.matched && nextCurrent.title && (
    !previousCurrent.matched
    || nextCurrent.title !== previousCurrent.title
    || (nextCurrent.videoId || null) !== (previousCurrent.videoId || null)
    || (nextCurrent.page || null) !== (previousCurrent.page || null)
    || (nextCurrent.part || '') !== (previousCurrent.part || '')
  )
  if (currentCourseChanged) selectedVideoId = null
  if (next.live) acceptLive(next.live)
  else if (liveDraft && next.progress?.videoId !== liveDraft.videoId) liveDraft = null
  connected = true
  stateStale = false
  lastStateContactAt = Date.now()
  $('#disconnected').hidden = true
  render()
  if (!graphInitialized) {
    graphInitialized = true
    loadGraphInitial()
  }
  if (!studyInitialized) {
    studyInitialized = true
    loadStudyInitial()
  }
  return true
}

function showDisconnected() {
  $('#disconnected').hidden = Boolean(appState && connected)
  if (!appState) {
    connected = false
    $('#connectionLabel').textContent = '本地服务未连接'
    $('#connection').className = 'connection is-disconnected'
  } else if (!connected) {
    $('#disconnected strong').textContent = '本地后台服务暂时断开'
    $('#disconnected p').textContent = '正在自动重试连接；服务恢复后本页会继续刷新，无需手动刷新。'
    renderConnection()
  }
}

function markDisconnected() {
  connected = false
  stateStale = true
  showDisconnected()
  updateCountdown()
}

function scheduleStreamReconnect() {
  if (stoppedManually || reconnectTimer) return
  const delay = Math.min(8000, 500 * (2 ** Math.min(reconnectAttempts, 4)))
  reconnectAttempts += 1
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    connect()
  }, delay)
}

function connect() {
  if (stoppedManually) return
  clearTimeout(reconnectTimer)
  reconnectTimer = null
  closeEvents()
  lastStreamAttemptAt = Date.now()
  const source = new EventSource('/api/events')
  eventsSource = source
  source.addEventListener('state', (event) => {
    if (eventsSource !== source) return
    lastStreamContactAt = Date.now()
    reconnectAttempts = 0
    let next
    try { next = JSON.parse(event.data) } catch { return }
    acceptState(next)
  })
  source.addEventListener('heartbeat', () => {
    if (eventsSource !== source) return
    lastStreamContactAt = Date.now()
    reconnectAttempts = 0
    // 心跳只说明连接仍在。若状态已经有一段时间没变新，立即用 HTTP 补拉一次，
    // 不把“连接未报错”误当成“界面状态是最新的”。
    if (!connected || stateStale || Date.now() - lastStateContactAt >= STATE_STALE_MS) refreshState()
  })
  source.addEventListener('live', (event) => {
    if (eventsSource !== source) return
    lastStreamContactAt = Date.now()
    reconnectAttempts = 0
    let next
    try { next = JSON.parse(event.data) } catch { return }
    if (acceptLive(next) && appState?.progress?.videoId === next.videoId) {
      // 草稿只存在于“当前正在整理”的进度视图；已完成的笔记始终显示校验后的终版。
      if (!$('#summaryProgress').hidden) renderLiveDraft(next.videoId)
    }
  })
  source.onopen = () => {
    if (eventsSource !== source) return
    lastStreamContactAt = Date.now()
    refreshState()
  }
  source.onerror = () => {
    if (eventsSource !== source) return
    // 不把恢复完全交给浏览器的自动重连：半开连接可能永远不报 error，
    // 报错后的重连也可能停住。这里明确关闭并持续按退避重试。
    closeEvents()
    scheduleStreamReconnect()
    refreshState()
  }
}

function monitorConnection() {
  if (stoppedManually) return
  const at = Date.now()
  if (!appState) {
    if (!stateRequest && at - lastSyncAttemptAt >= 2000) refreshState()
    if (!eventsSource && !reconnectTimer) connect()
    return
  }
  const observer = appState.observer || {}
  if (at - lastStateContactAt >= STATE_STALE_MS) {
    if (!stateStale) {
      stateStale = true
      renderConnection()
    }
    if (!stateRequest && at - lastSyncAttemptAt >= 1500) refreshState()
  }
  // SSE 可能悄悄不再送消息（休眠/网络切换）。HTTP 能补到状态，但为了恢复
  // 实时推送，仍定期换一条新连接；普通浏览器报错后的自动重连也由这里兜底。
  // 记住最近一次“开始连接”的时间：如果服务端正忙，连接可能还在建立中，
  // 不能把尚未 onopen 的连接误判为半开连接而反复新建（会形成连接风暴）。
  const streamIdleMs = at - Math.max(lastStreamContactAt, lastStreamAttemptAt)
  if (eventsSource && streamIdleMs >= STATE_STALE_MS) {
    connect()
  } else if (!eventsSource && !reconnectTimer) {
    scheduleStreamReconnect()
  }
  // 倒计时到点时，不等下一次 SSE/心跳，马上取一次新状态。
  const due = Number.isFinite(observer.nextPollAt) && at >= observer.nextPollAt
  if (due && !stateRequest && at - lastSyncAttemptAt >= 1500) refreshState()
}

function resumeSync() {
  if (stoppedManually || document.visibilityState === 'hidden') return
  refreshState()
  if (!eventsSource && !reconnectTimer) connect()
  else if (eventsSource && Date.now() - Math.max(lastStreamContactAt, lastStreamAttemptAt) >= STATE_STALE_MS) {
    connect()
  }
}

function renderConnection() {
  const label = $('#connectionLabel')
  const wrap = $('#connection')
  if (stoppedManually) {
    wrap.className = 'connection is-disconnected'
    label.textContent = '后台服务已退出'
  } else if (!appState || !connected) {
    wrap.className = 'connection is-disconnected'
    label.textContent = appState ? '后台服务已断开' : '正在连接本地服务'
    if (!appState) wrap.className = 'connection is-connecting'
  } else if (!appState.settings.enabled) {
    wrap.className = 'connection is-connected'
    label.textContent = '已连接 · 自动识别暂停'
  } else if (stateStale) {
    wrap.className = 'connection is-connected'
    label.textContent = '正在自动同步…'
  } else {
    wrap.className = 'connection is-connected'
    label.textContent = '本地服务已连接'
  }
}

function latestRelevantJob() {
  if (!appState?.jobs?.length) return null
  return appState.jobs[0]
}

function render() {
  if (!appState) return
  renderConnection()
  renderTopControls()
  renderPolling()
  renderSummary()
  renderLibrary()
  renderAskInfo()
  updateElapsed()
  updateCountdown()
  if (!hashHandled && location.hash === '#settings') {
    hashHandled = true
    openSettings()
  }
}

function renderTopControls() {
  const toggle = $('#enabledToggle')
  toggle.checked = Boolean(appState.settings.enabled)
  toggle.disabled = !connected
  $('#settingsButton').disabled = !connected && !appState
  const providerReady = appState.provider?.ready
  const showBanner = connected && appState.provider && !providerReady
  $('#setupBanner').hidden = !showBanner
}

function renderPolling() {
  const observer = appState.observer
  const enabled = appState.settings.enabled
  const job = latestRelevantJob()
  let badgeText = '运行中'
  let badgeClass = 'badge'
  if (!enabled) { badgeText = '已暂停'; badgeClass = 'badge neutral' }
  else if (!appState.provider?.ready) { badgeText = '等待模型'; badgeClass = 'badge is-warn' }
  else if (job && job.state === 'processing') { badgeText = '正在总结'; badgeClass = 'badge is-busy' }
  else if (observer.polling) { badgeText = '正在轮询'; badgeClass = 'badge is-busy' }
  else if (observer.lastResult?.kind === 'poll_error') { badgeText = '读取失败'; badgeClass = 'badge is-error' }
  $('#pollBadge').className = badgeClass
  $('#pollBadgeText').textContent = badgeText

  const current = observer.current || {}
  const obsCard = $('#observationCard')
  const stable = $('#stableBox')
  if (!enabled) {
    $('#observationKind').textContent = '自动识别已暂停'
    $('#observationTitle').textContent = '打开总开关后继续观察'
    $('#observationUrl').textContent = '暂停期间不会发起新轮询；已经开始的文档会安全完成。'
    stable.hidden = true
    obsCard.classList.remove('is-matched')
  } else if (current.matched && current.title) {
    $('#observationKind').textContent = (current.bvid
      ? '已识别 B 站视频' + (current.page ? ` · 第 ${current.page} P` : '')
      : current.source === 'bilibili-client-title' ? '已识别 B 站视频 · 客户端窗口' : '已识别 B 站视频 · 标题候选'
    )
    $('#observationTitle').textContent = lessonDisplayTitle(current.title, current.part)
    $('#observationUrl').textContent = current.url || `BV ${current.bvid || ''}${current.page ? ` · 分 P ${current.page}` : ''}`
    const known = observer.lastResult?.kind === 'already_known' || observer.lastResult?.kind === 'duplicate'
    stable.hidden = known
    if (!known) {
      const count = current.stableCount || 0
      const required = current.requiredPolls || observer.requiredPolls || 2
      const dots = $('#stableDots')
      dots.replaceChildren()
      for (let i = 0; i < required; i++) dots.append(el('i', i < count ? 'on' : ''))
      $('#stableCount').textContent = `${count} / ${required}`
    }
    obsCard.classList.add('is-matched')
  } else {
    $('#observationKind').textContent = observer.polling ? '正在留意 B 站视频' : '等待下一个课程'
    $('#observationTitle').textContent = '暂未发现正在播放的 B 站课程'
    $('#observationUrl').textContent = '在浏览器或 B 站桌面客户端打开视频即可；小窗播放或窗口在后台也能被识别，其他网页不会被记录。'
    stable.hidden = true
    obsCard.classList.remove('is-matched')
  }

  const input = $('#intervalInput')
  if (!intervalDirty && document.activeElement !== input) input.value = String(Math.round((observer.intervalMs || appState.settings.pollIntervalMs) / 1000))
  for (const button of document.querySelectorAll('.chip-button')) {
    button.classList.toggle('is-selected', Number(button.dataset.seconds) === Number(input.value))
  }
  const disabled = !enabled || !connected
  $('#pollNow').disabled = disabled || pollBusy || observer.polling
  $('#pollNow').classList.toggle('is-busy', pollBusy || observer.polling)
  $('#intervalSave').disabled = !intervalDirty || !enabled
  $('#intervalInput').disabled = !enabled
  for (const b of document.querySelectorAll('.chip-button')) b.disabled = !enabled
  const message = enabled ? (observer.lastResult?.message || '等待轮询') : '自动识别已暂停，打开右上角开关即可继续'
  const pm = $('#pollMessage')
  pm.textContent = message
  pm.classList.toggle('is-error', observer.lastResult?.kind === 'poll_error' || observer.lastResult?.kind === 'failed')
  $('#lastPollText').textContent = observer.lastPollAt ? `上次 ${formatClock(observer.lastPollAt)}` : '尚未轮询'
}

function updateCountdown() {
  if (!appState) return
  const o = appState.observer
  const countdown = $('#countdown')
  const progress = $('#countdownProgress')
  if (!appState.settings.enabled) {
    countdown.textContent = '已暂停'
    progress.value = 0
    return
  }
  if (o.polling) {
    countdown.textContent = '正在轮询'
    progress.value = progress.max
    return
  }
  if (!o.nextPollAt) { countdown.textContent = '准备中'; progress.value = 0; return }
  if (stateStale) {
    countdown.textContent = '同步中…'
    progress.value = 0
    return
  }
  const rawRemaining = o.nextPollAt - Date.now()
  if (rawRemaining <= 0) {
    // 到点但新状态还没回来：明确告诉用户正在取最新状态，不把“0 秒”留在页面上。
    countdown.textContent = '同步中…'
    progress.value = progress.max
    return
  }
  const remaining = rawRemaining
  const total = o.intervalMs || appState.settings.pollIntervalMs
  const seconds = Math.ceil(remaining / 1000)
  countdown.textContent = seconds >= 60 ? `${Math.floor(seconds / 60)} 分 ${String(seconds % 60).padStart(2, '0')} 秒` : `${seconds} 秒`
  progress.max = Math.max(1, total)
  progress.value = Math.max(0, Math.min(total, total - remaining))
}

function renderSummary() {
  const latest = latestRelevantJob()
  const inProgress = latest && ['processing', 'queued', 'retry', 'failed'].includes(latest.state)
  const target = chooseSummaryTarget({
    selectedVideoId, hasActiveJob: Boolean(inProgress), current: appState.observer?.current || {},
    latestNoteId: appState.latestNoteId,
  })
  if (target.kind === 'progress') {
    renderProgress(latest)
    return
  }
  // 已看到当前课程，但还没把它和知识库里的笔记、正在建立的档案对应起来时，
  // 绝不能继续展示上一个视频的旧总结。先明确显示“正在确认这一课”。
  if (target.kind === 'pending-current') {
    showCurrentPending({ title: target.title })
    return
  }
  const wantedId = target.kind === 'note' ? target.videoId : null
  if (!wantedId) {
    showSummaryEmpty()
    return
  }
  if (note && note.videoId === wantedId) {
    renderNote(note)
    return
  }
  $('#summaryEmpty').hidden = true
  $('#notePreview').hidden = true
  $('#summaryProgress').hidden = true
  $('#summaryBadge').textContent = '读取中'
  $('#summaryBadge').className = 'badge neutral'
  if (noteRequestId === 0 || note?._requestedId !== wantedId) loadNote(wantedId)
  if (inProgress) renderProgress(latest)
}

async function loadNote(videoId) {
  noteRequestId += 1
  const requestId = noteRequestId
  try {
    const loaded = await api(`/api/notes/${encodeURIComponent(videoId)}`)
    if (requestId !== noteRequestId) return
    loaded._requestedId = videoId
    note = loaded
    renderSummary()
  } catch (error) {
    if (requestId === noteRequestId) toast(error.message, true)
  }
}

function showSummaryEmpty() {
  $('#summaryProgress').hidden = true
  $('#notePreview').hidden = true
  $('#summaryEmpty').hidden = false
  $('#emptySummaryTitle').textContent = '还没有正在整理的课程'
  $('#emptySummaryText').textContent = '识别到一个新的 B 站课程后，这里会依次显示资料采集、讲解识别、总结和证据校验进度。'
  $('#summaryBadge').textContent = '等待中'
  $('#summaryBadge').className = 'badge neutral'
  $('#summaryTitle').textContent = '知识正在成形'
}

function showCurrentPending(current) {
  $('#summaryProgress').hidden = true
  $('#notePreview').hidden = true
  $('#summaryEmpty').hidden = false
  $('#summaryTitle').textContent = '正在跟住当前课程'
  $('#summaryBadge').textContent = '确认中'
  $('#summaryBadge').className = 'badge is-busy'
  $('#emptySummaryTitle').textContent = '正在确认这一课的知识点'
  $('#emptySummaryText').textContent = `已看到《${current.title}》。正在核对视频并建立这一课的实时笔记；确认后会只显示当前视频的草稿和终版。`
}

function stageItems(currentStage, progress = null) {
  const list = $('#stageList')
  list.replaceChildren()
  const currentIndex = STAGES.findIndex(([key]) => key === currentStage)
  const frameStatus = progress?.frameStatus
  const frameSkipped = frameStatus && ['disabled', 'unavailable', 'skipped', 'failed'].includes(frameStatus)
  STAGES.forEach(([key, label], index) => {
    const li = el('li', 'stage')
    let status = 'is-pending'
    if (currentStage === 'error') status = 'is-pending'
    else if (currentStage === 'completed') status = 'is-done'
    else if (index < currentIndex) status = 'is-done'
    else if (index === currentIndex) status = 'is-active'
    if (key === 'frames' && frameSkipped && !['completed', 'error', 'frames'].includes(currentStage)) {
      status = 'is-pending'
      li.classList.add('is-skipped')
    }
    li.classList.add(status)
    li.dataset.stage = key
    li.append(el('span', 'stage-dot'))
    li.append(el('span', '', label))
    list.append(li)
  })
}

function acceptLive(next) {
  if (!next || typeof next !== 'object' || !next.videoId) return false
  const current = liveDraft
  if (current && current.videoId === next.videoId && Number.isFinite(Number(next.revision)) && Number(next.revision) < Number(current.revision)) return false
  liveDraft = next
  liveRenderSignature = ''
  return true
}

function renderLiveDraft(videoId = appState?.progress?.videoId) {
  const box = $('#liveNotes')
  const partsBox = $('#liveParts')
  const live = liveDraft && liveDraft.videoId === videoId ? liveDraft : null
  if (!live) {
    box.hidden = true
    liveRenderSignature = ''
    return
  }
  const signature = `${live.videoId}:${live.revision}`
  if (!box.hidden && signature === liveRenderSignature) return
  liveRenderSignature = signature
  box.hidden = false
  const labels = { preparing: '准备中', listening: '正在随讲解整理', streaming: '草稿 · 待校正', finalizing: '正在修订终版', revised: '终版已修订', failed: '未完成' }
  $('#liveStatusText').textContent = labels[live.status] || '草稿 · 待校正'
  $('#liveMessage').textContent = live.status === 'failed' ? (live.error || live.message || '实时笔记没有完成') : (live.message || '')
  partsBox.replaceChildren()
  for (const part of live.parts || []) {
    const article = el('article', 'live-part is-' + (part.status || 'draft'))
    const head = el('div', 'live-part-head')
    head.append(el('span', '', `讲解片段 ${part.index + 1} · ${part.label}${part.source === 'incremental' ? ' · 随堂草稿' : ''}`))
    head.append(el('span', 'live-part-status', part.status === 'streaming' ? '正在随讲解整理…' : part.status === 'error' ? '未完成' : live.status === 'revised' ? '已由终版校正' : '草稿 · 待校正'))
    article.append(head)
    const bodyText = part.text || (part.status === 'streaming' ? '正在听这一段…' : '')
    article.append(el('pre', 'live-text', bodyText))
    if (part.error) article.append(el('p', 'live-message', part.error))
    partsBox.append(article)
  }
}

function renderProgress(job) {
  $('#summaryEmpty').hidden = true
  $('#notePreview').hidden = true
  $('#summaryProgress').hidden = false
  let progress = appState.progress && appState.progress.videoId === job.videoId ? appState.progress : null
  const waitingForModel = !appState.provider?.ready && ['queued', 'retry'].includes(job.state)
  let stage = progress?.stage || (job.state === 'processing' ? 'fetching' : job.state === 'failed' ? 'error' : 'queued')
  let message = progress?.message || ''
  if (waitingForModel) message = '等待配置模型 API；配置可用后这个任务会自动继续。'
  else if (job.state === 'queued' && !message) message = '已加入队列，马上开始。'
  else if (job.state === 'retry' && !message) message = job.error || '稍后自动重试。'
  else if (job.state === 'failed') message = job.error || progress?.message || '处理失败。'
  else if (job.state === 'processing' && !progress) message = '后台正在处理这门课程。'
  $('#progressSubject').textContent = progress?.subject || job.subject || (appState.provider?.ready ? (waitingForModel ? '等待模型' : '正在识别学科') : '等待模型')
  $('#progressTitle').textContent = lessonDisplayTitle(job.title, job.part) || '正在准备课程'
  $('#progressMessage').textContent = message
  elapsedStart = progress?.startedAt || job.createdAt || job.updatedAt
  let badgeText = '正在总结', badgeClass = 'badge is-busy'
  if (waitingForModel) { badgeText = '等待模型'; badgeClass = 'badge is-warn' }
  else if (job.state === 'failed') { badgeText = '需要处理'; badgeClass = 'badge is-error' }
  else if (job.state === 'queued') { badgeText = '排队中'; badgeClass = 'badge neutral' }
  else if (job.state === 'retry') { badgeText = '稍后重试'; badgeClass = 'badge is-warn' }
  $('#summaryBadge').textContent = badgeText
  $('#summaryBadge').className = badgeClass
  $('#summaryTitle').textContent = '知识正在成形'
  stageItems(stage, progress)
  renderLiveDraft(job.videoId)

  const chips = $('#evidenceChips')
  chips.replaceChildren()
  const counts = progress?.counts
  if (counts) {
    const add = (label, value) => {
      const chip = el('span', 'evidence-chip')
      chip.append(document.createTextNode(label + ' '))
      chip.append(el('strong', '', String(value)))
      chips.append(chip)
    }
    add(counts.description ? '简介' : '无简介', counts.description ? '可用' : '缺失')
    add('讲解内容', counts.transcript || 0)
    const frameChipText = frameEvidenceLabel({ count: counts.frames || 0, status: progress.frameStatus, range: progress.frameRange })
    if (frameChipText) {
      const frameChip = el('span', 'evidence-chip', frameChipText)
      if (progress.frameReason && ['failed', 'unavailable', 'skipped'].includes(progress.frameStatus)) frameChip.title = progress.frameReason
      chips.append(frameChip)
    }
    const vlmChipText = vlmEvidenceLabel({ count: counts.vlm || 0, status: progress.vlmStatus, range: progress.vlmRange })
    if (vlmChipText) {
      const vlmChip = el('span', 'evidence-chip', vlmChipText)
      if (progress.vlmReason && ['failed', 'unavailable', 'empty'].includes(progress.vlmStatus)) vlmChip.title = progress.vlmReason
      chips.append(vlmChip)
    }
    add('弹幕', counts.danmaku || 0)
    add('评论', counts.comments || 0)
    if (progress.transcriptSource === 'local-asr') chips.append(el('span', 'evidence-chip', '自动识别可能有少量误差'))
  }

  const errorBox = $('#progressError')
  errorBox.hidden = job.state !== 'failed'
  if (job.state === 'failed') $('#progressErrorText').textContent = job.error || message
  $('#retryButton').disabled = job.state !== 'failed'
  $('#retryButton').dataset.videoId = job.videoId
}

function renderNote(value) {
  $('#summaryEmpty').hidden = true
  $('#summaryProgress').hidden = true
  const preview = $('#notePreview')
  preview.hidden = false
  const n = value.note
  const meta = value.video || {}
  $('#summaryBadge').textContent = '已整理'
  $('#summaryBadge').className = 'badge'
  $('#summaryTitle').textContent = '知识总结'
  $('#noteSubject').textContent = value.subject?.name || '未分类'
  const metaBits = [meta.author, meta.duration, meta.date].filter(Boolean)
  $('#noteMeta').textContent = metaBits.join(' · ')
  $('#noteTitle').textContent = lessonDisplayTitle(value.title || meta.title, meta.part) || '视频知识笔记'
  const liveForNote = liveDraft && liveDraft.videoId === value.videoId ? liveDraft : null
  const finalVersion = Boolean(n.finalVersion || (n.sections || []).some((section) => (section.extensions || []).length))
  const revisingNow = liveForNote && ['revised', 'finalizing'].includes(liveForNote.status)
  const verification = verificationView(n.verification)
  let summaryBadgeText = finalVersion || revisingNow ? '终版' : '已整理'
  if (finalVersion && !revisingNow) {
    if (verification.tone === 'ok') summaryBadgeText += ' · 已核验'
    else if (verification.tone === 'warn' || verification.tone === 'error') summaryBadgeText += ' · 待核对'
  }
  $('#summaryBadge').textContent = summaryBadgeText
  $('#summaryBadge').className = verification.tone === 'warn' ? 'badge is-warn' : verification.tone === 'error' ? 'badge is-error' : 'badge'
  const revisionNote = $('#revisionNote')
  if (revisingNow) {
    revisionNote.hidden = false
    revisionNote.textContent = liveForNote.status === 'revised'
      ? '终版：已对照完整讲解，修正前面实时草稿中的不完整或不准确表述。'
      : '终版正在修订：完整讲解已收到，正在校正前面的实时草稿。'
  } else if (finalVersion) {
    revisionNote.hidden = false
    const frameBit = value.coverage?.frameAvailable ? '和视频画面内容' : ''
    revisionNote.textContent = `终版：已对照完整讲解${frameBit}校正，并为每个知识主题附上结合视频知识点的拓展。`
  } else revisionNote.hidden = true
  const signature = JSON.stringify([value.videoId, n.summary, n.takeaways?.length, n.sections?.length, n.sections, n.finalVersion, value.coverage?.note, value.session?.status, value.documentId, liveForNote?.status || '', n.verification?.status || '', n.verification?.checkedAt || 0])
  // SSE 会周期性重发状态。内容没变时不要重建 <details>，否则用户展开的主题会被收起。
  if (renderedNote === value && renderedNoteSignature === signature) return
  renderedNote = value
  renderedNoteSignature = signature
  $('#noteSummary').textContent = n.summary || '这份笔记还没有摘要。'
  const verificationBox = $('#noteVerification')
  if (verificationBox) {
    verificationBox.hidden = false
    verificationBox.className = `verification-summary is-${verification.tone}`
    verificationBox.replaceChildren()
    const vHead = el('div', 'verification-head')
    vHead.append(el('strong', 'verification-label', verification.label))
    if (verification.counts) vHead.append(el('span', 'verification-counts', verification.counts))
    verificationBox.append(vHead)
    const vMessage = verification.message || (verification.status === 'none' ? '这份笔记还没有完成逐条证据核验。' : '')
    if (vMessage) verificationBox.append(el('p', 'verification-message', vMessage))
    if (['verified', 'revised', 'needs_review', 'failed'].includes(verification.status)) {
      verificationBox.append(el('p', 'verification-note', '核验为模型辅助检查，可能存在误差；重要内容请对照原视频核实。'))
    }
    if (verification.flagged.length) {
      const details = el('details', 'verification-flagged')
      details.append(el('summary', '', `查看未充分支持的结论（${verification.flagged.length}）`))
      const list = el('ul', 'verification-flag-list')
      for (const claim of verification.flagged) {
        const li = el('li')
        li.append(el('span', 'claim-flag is-' + (claim.status === 'partial' ? 'warn' : 'error'), claim.statusLabel))
        li.append(document.createTextNode(` ${claim.location}：${claim.reason || '证据不够充分'}`))
        if (claim.quotes?.length) li.append(el('span', 'verification-quote', ` 引文：“${claim.quotes[0].quote}”`))
        list.append(li)
      }
      details.append(list)
      verificationBox.append(details)
    }
  }
  const takeaways = $('#noteTakeaways')
  takeaways.replaceChildren()
  for (const item of n.takeaways || []) takeaways.append(el('li', '', item))
  takeaways.hidden = !(n.takeaways || []).length
  const sections = $('#noteSections')
  sections.replaceChildren()
  let opened = openSections.get(value.videoId)
  if (!opened) { opened = new Set([0]); openSections.set(value.videoId, opened) }
  ;(n.sections || []).forEach((section, index) => {
    const details = el('details', 'note-section')
    details.open = opened.has(index)
    details.addEventListener('toggle', () => {
      if (details.open) opened.add(index)
      else opened.delete(index)
    })
    const summary = el('summary', 'section-summary')
    summary.append(el('h3', '', section.title || `主题 ${index + 1}`))
    const sectionDownload = el('a', 'section-download', '下载本知识点')
    sectionDownload.href = `/api/notes/${encodeURIComponent(value.videoId)}/sections/${index}/download`
    sectionDownload.title = '把当前这个知识点单独下载为 Word'
    sectionDownload.addEventListener('click', (event) => event.stopPropagation())
    sectionDownload.addEventListener('keydown', (event) => { if (event.key === 'Enter') event.stopPropagation() })
    summary.append(sectionDownload)
    details.append(summary)
    const ul = el('ul')
    for (const point of section.points || []) {
      const li = el('li')
      li.append(document.createTextNode(point.text || ''))
      const pointFlag = pointVerificationFlag(point)
      if (pointFlag) {
        const badge = el('span', 'claim-flag is-' + pointFlag.tone, pointFlag.text)
        if (pointFlag.detail) badge.title = pointFlag.detail
        li.append(badge)
      }
      if (point.aside) li.append(el('span', 'point-aside', '补充：' + point.aside))
      ul.append(li)
    }
    details.append(ul)
    if ((section.extensions || []).length) {
      const extensionBox = el('div', 'section-extension')
      extensionBox.append(el('span', 'extension-label', '拓展讲解 · 结合视频知识点（AI 补充，非讲师原话）'))
      for (const extension of section.extensions) {
        if (extension.title) extensionBox.append(el('h4', '', extension.title))
        const extFlag = pointVerificationFlag(extension)
        if (extFlag) {
          const badge = el('span', 'claim-flag is-' + extFlag.tone, extFlag.text)
          if (extFlag.detail) badge.title = extFlag.detail
          extensionBox.append(badge)
        }
        if (extension.body) {
          const body = el('div', 'extension-body')
          appendRichText(body, extension.body)
          extensionBox.append(body)
        } else if (extension.text) {
          const block = el('div', 'extension-block')
          block.append(el('strong', 'extension-key', '它是什么'))
          block.append(el('p', '', extension.text))
          extensionBox.append(block)
        }
        if ((extension.advantages || []).length) {
          const block = el('div', 'extension-block')
          block.append(el('strong', 'extension-key', '优点与适用'))
          const list = el('ul', 'extension-list')
          for (const item of extension.advantages) list.append(el('li', '', item))
          block.append(list)
          extensionBox.append(block)
        }
        if ((extension.howTo || []).length) {
          const block = el('div', 'extension-block')
          block.append(el('strong', 'extension-key', '怎么做'))
          const list = el('ol', 'extension-list')
          for (const item of extension.howTo) list.append(el('li', '', item))
          block.append(list)
          extensionBox.append(block)
        }
        if (extension.example) {
          const block = el('div', 'extension-block')
          block.append(el('strong', 'extension-key', '例子'))
          block.append(el('p', '', extension.example))
          extensionBox.append(block)
        }
      }
      details.append(extensionBox)
    }
    sections.append(details)
  })
  sections.hidden = !(n.sections || []).length
  $('#noteCoverage').textContent = cleanCoverageNote(value.coverage?.note)
  $('#deliveryStatus').textContent = value.session?.stale
    ? '页面与 Word 已更新 · DSH 会话中仍是上一版附件'
    : value.session?.status === 'delivered'
      ? 'DSH 学习会话已交付'
      : 'Word 已就绪 · DSH 会话可在 DSH 运行时补送'
  const link = $('#downloadWord')
  if (value.documentId) {
    link.href = `/api/documents/${encodeURIComponent(value.documentId)}`
    link.hidden = false
  } else link.hidden = true
}

function renderLibrary() {
  const all = appState.notes || []
  const filters = $('#subjectFilters')
  const subjects = [...new Set(all.map((n) => n.subject).filter(Boolean))]
  if (subjectFilter !== 'all' && !subjects.includes(subjectFilter)) subjectFilter = 'all'
  filters.replaceChildren()
  if (subjects.length > 1) {
    for (const [key, label] of [['all', '全部'], ...subjects.map((s) => [s, s])]) {
      const b = el('button', 'filter-button' + (subjectFilter === key ? ' is-active' : ''), label)
      b.type = 'button'
      b.setAttribute('aria-pressed', String(subjectFilter === key))
      b.addEventListener('click', () => { subjectFilter = key; renderLibrary() })
      filters.append(b)
    }
  }
  const list = $('#noteList')
  list.replaceChildren()
  const shown = all.filter((n) => subjectFilter === 'all' || n.subject === subjectFilter)
  $('#libraryEmpty').hidden = shown.length > 0
  $('#libraryTitle').textContent = shown.length ? `最近整理的笔记 · ${shown.length}` : '最近整理的笔记'
  for (const n of shown) {
    const displayTitle = lessonDisplayTitle(n.title, n.part) || '未命名课程'
    const card = el('article', 'note-card' + ((selectedVideoId || appState.latestNoteId) === n.videoId ? ' is-selected' : ''))
    const openButton = el('button', 'note-open')
    openButton.type = 'button'
    openButton.setAttribute('aria-pressed', String((selectedVideoId || appState.latestNoteId) === n.videoId))
    openButton.setAttribute('aria-label', `查看笔记：${displayTitle}`)
    const meta = el('div', 'card-meta')
    meta.append(el('span', '', n.subject || '未分类'))
    meta.append(el('span', '', shortDate(n.createdAt)))
    openButton.append(meta)
    openButton.append(el('h3', '', displayTitle))
    openButton.append(el('p', '', n.summary || '暂无摘要'))
    const tail = el('span', 'card-tail', '查看笔记 →')
    openButton.append(tail)
    openButton.addEventListener('click', () => {
      selectedVideoId = n.videoId
      note = null
      render()
      loadNote(n.videoId)
    })
    const deleteButton = el('button', 'note-delete', '删除')
    deleteButton.type = 'button'
    deleteButton.setAttribute('aria-label', `删除笔记：${displayTitle}`)
    deleteButton.addEventListener('click', () => askDelete(n))
    card.append(openButton, deleteButton)
    list.append(card)
  }
}

function updateElapsed() {
  const node = $('#progressElapsed')
  if (!elapsedStart || $('#summaryProgress').hidden) return
  const seconds = Math.max(0, Math.round((Date.now() - elapsedStart) / 1000))
  node.textContent = `${seconds} 秒`
}

function syncSettingsForm() {
  if (!appState) return
  const p = appState.provider
  $('#baseUrlInput').value = p.baseUrl || ''
  $('#modelInput').value = p.model || ''
  $('#apiKeyInput').value = ''
  $('#apiKeyInput').placeholder = p.hasKey ? `已保存 ${p.maskedKey}，留空不修改` : '请输入 API Key'
  $('#keyHint').textContent = p.hasKey ? 'API Key 已用当前 Windows 用户加密保存；留空会继续使用原 Key。' : 'Key 使用当前 Windows 用户的系统加密保存，页面不会回显明文。'
  $('#stablePollsInput').value = String(appState.settings.stablePolls)
  $('#providerSaved').textContent = p.configured ? '已配置' : '未配置'
  $('#providerMessage').textContent = ''
  $('#providerMessage').className = 'inline-message'
  $('#advancedMessage').textContent = ''
  $('#advancedMessage').className = 'inline-message'
  const vision = appState.vision || {}
  const visionToggle = $('#visionToggle')
  if (visionToggle) {
    visionToggle.checked = vision.enabled !== false && vision.mode !== 'off'
    visionToggle.disabled = Boolean(vision.mode === 'off' || !vision.available)
  }
  const visionStatus = $('#visionAvailability')
  if (visionStatus) {
    if (vision.mode === 'off') visionStatus.textContent = '配置中已关闭'
    else if (vision.available) visionStatus.textContent = '本地已就绪'
    else visionStatus.textContent = '本地依赖未安装'
  }
  const visionHint = $('#visionHint')
  if (visionHint) {
    if (vision.mode === 'off') visionHint.textContent = '配置文件中 vision 已设为 off，需要修改配置并重启后台后才能启用。'
    else if (vision.available) visionHint.textContent = '从视频画面按变化提取 PPT、板书、公式和代码文字，只在本机识别，不上传视频画面；只有识别出的文字会作为证据交给已配置的模型。下一节课程开始生效。'
    else visionHint.textContent = `尚未安装画面采集依赖：${vision.reason || '缺少 yt-dlp、ffmpeg 或本地文字识别'}。可运行 scripts\\setup_vision.ps1 安装后重启后台。`
  }
  const visionMessage = $('#visionMessage')
  if (visionMessage) {
    visionMessage.textContent = ''
    visionMessage.className = 'inline-message'
  }
  const verification = appState.verification || {}
  const verificationToggle = $('#verificationToggle')
  if (verificationToggle) {
    verificationToggle.checked = verification.enabled !== false && verification.mode !== 'off'
    verificationToggle.disabled = Boolean(verification.mode === 'off' || !verification.available)
  }
  const verificationState = $('#verificationState')
  if (verificationState) {
    if (verification.mode === 'off') verificationState.textContent = '配置中已关闭'
    else if (verification.available) verificationState.textContent = '模型已配置'
    else verificationState.textContent = '配置模型后可用'
  }
  const verificationHint = $('#verificationHint')
  if (verificationHint) {
    if (verification.mode === 'off') verificationHint.textContent = '配置文件中 verification 已设为 off，需要修改配置并重启后台后才能启用。'
    else if (!verification.available) verificationHint.textContent = '先在“模型连接”配置模型并保存；未配置模型时笔记会标记为尚未核验。启用后会逐条检查结论是否有证据支持，并只发送与每组结论相关的证据。'
    else verificationHint.textContent = '生成终版笔记后，逐条检查结论是否被视频讲解、画面文字或简介支持；证据不足或矛盾的结论会自动收窄、修订或移除并标注。会额外调用你已配置的模型，只发送与每组结论相关的证据。'
  }
  const verificationMessage = $('#verificationMessage')
  if (verificationMessage) {
    verificationMessage.textContent = ''
    verificationMessage.className = 'inline-message'
  }
  const lv = appState.localVlm || {}
  const vlmEnabled = $('#vlmEnabled')
  if (vlmEnabled) vlmEnabled.checked = Boolean(lv.enabled)
  const vlmBaseUrl = $('#vlmBaseUrl')
  if (vlmBaseUrl && document.activeElement !== vlmBaseUrl) vlmBaseUrl.value = lv.baseUrl || 'http://127.0.0.1:11434/v1'
  const vlmModel = $('#vlmModel')
  if (vlmModel && document.activeElement !== vlmModel) vlmModel.value = lv.model || ''
  const vlmTimeout = $('#vlmTimeoutMs')
  if (vlmTimeout && document.activeElement !== vlmTimeout) vlmTimeout.value = String(lv.timeoutMs || 60000)
  const vlmMax = $('#vlmMaxFrames')
  if (vlmMax && document.activeElement !== vlmMax) vlmMax.value = String(lv.maxFrames || 6)
  const vlmState = $('#vlmState')
  if (vlmState) {
    const status = lv.status || 'disabled'
    if (status === 'unconfigured') vlmState.textContent = '未配置模型'
    else if (status === 'unavailable') vlmState.textContent = '不可用'
    else if (status === 'ok') vlmState.textContent = '本地可用' + (lv.lastFrames ? ` · 上次 ${lv.lastFrames} 帧` : '')
    else if (status === 'configured') vlmState.textContent = '已配置'
    else vlmState.textContent = '未启用'
    vlmState.title = lv.reason || ''
  }
  const vlmHint = $('#vlmHint')
  if (vlmHint) {
    if (lv.status === 'unavailable') vlmHint.textContent = `本地 VLM 当前不可用：${lv.reason || '请检查本机服务是否已启动、模型名和地址是否正确'}。画面解读失败不会阻断笔记，仍会使用画面文字与其他证据。`
    else if (lv.status === 'unconfigured') vlmHint.textContent = '已开启本地 VLM，但还没有填写模型名；请填写本机已启动服务的模型名并保存。默认关闭，不会自动下载模型。'
    else if (lv.status === 'configured') vlmHint.textContent = '本地 VLM 已配置但尚未验证；可点击“测试连接”，或等下一节课程处理时自动尝试。视频帧只会发送到这个回环地址。'
    else if (lv.status === 'ok') vlmHint.textContent = '本地 VLM 可用。它会解读关键帧中的图表、公式、代码结构和流程关系，结果作为独立证据“画面解读”（AI 可能出错），不会覆盖画面文字。'
    else vlmHint.textContent = '可选：通过本机回环地址上的 OpenAI 兼容视觉接口（如本机运行的 Ollama / LM Studio）理解关键帧中的图表、公式、代码结构和流程关系。默认关闭；视频帧只发送到本机配置的回环地址，不发送给云端文本模型；服务不可用或失败时继续使用画面文字与其他证据。'
  }
  const vlmMessage = $('#vlmMessage')
  if (vlmMessage) {
    vlmMessage.textContent = ''
    vlmMessage.className = 'inline-message'
  }
}

function openSettings() {
  syncSettingsForm()
  const dialog = $('#settingsDialog')
  if (!dialog.open) dialog.showModal()
}

async function setBusy(button, busy, label) {
  if (!button.dataset.label) button.dataset.label = button.textContent
  button.disabled = busy
  button.classList.toggle('is-busy', busy)
  button.textContent = busy ? label : button.dataset.label
}

async function toggleEnabled(event) {
  const desired = event.target.checked
  event.target.disabled = true
  try {
    acceptState(await api('/api/settings', { method: 'PATCH', body: { enabled: desired } }))
    toast(desired ? '已开启自动识别' : '已暂停自动识别；当前任务会安全完成')
  } catch (error) {
    event.target.checked = !desired
    toast(error.message, true)
  } finally {
    event.target.disabled = false
    if (appState) render()
  }
}

async function saveInterval(seconds) {
  clearTimeout(toastTimer)
  const error = $('#intervalError')
  error.hidden = true
  const value = Number(seconds)
  if (!Number.isInteger(value) || value < 3 || value > 3600) {
    error.textContent = '请输入 3 到 3600 之间的整数秒。'
    error.hidden = false
    return
  }
  const button = $('#intervalSave')
  button.disabled = true
  try {
    const next = await api('/api/settings', { method: 'PATCH', body: { pollIntervalMs: value * 1000 } })
    intervalDirty = false
    acceptState(next)
    toast(`轮询间隔已改为 ${value} 秒，下一次轮询已重新计时`)
  } catch (err) {
    error.textContent = err.message
    error.hidden = false
  } finally {
    if (appState) render()
  }
}

async function pollNow() {
  if (pollBusy) return
  pollBusy = true
  renderPolling()
  try {
    const result = await api('/api/poll', { method: 'POST', body: {} })
    if (result?.reason) toast(result.reason, true)
    await refreshState()
    if (appState?.observer?.lastResult?.message) toast(appState.observer.lastResult.message)
  } catch (error) {
    toast(error.message, true)
  } finally {
    pollBusy = false
    renderPolling()
  }
}

async function retryJob() {
  const id = $('#retryButton').dataset.videoId
  if (!id) return
  const button = $('#retryButton')
  button.disabled = true
  try {
    const result = await api('/api/retry', { method: 'POST', body: { videoId: id } })
    toast(result.message || '已重新排队')
    await refreshState()
  } catch (error) {
    toast(error.message, true)
    button.disabled = false
  }
}

async function saveProvider() {
  const button = $('#saveProvider')
  const message = $('#providerMessage')
  const body = {
    baseUrl: $('#baseUrlInput').value.trim(),
    model: $('#modelInput').value.trim(),
  }
  const key = $('#apiKeyInput').value.trim()
  if (key) body.apiKey = key
  setBusy(button, true, '正在保存…')
  message.textContent = ''
  message.className = 'inline-message'
  try {
    const result = await api('/api/provider', { method: 'PUT', body })
    message.textContent = result.message
    message.classList.add('is-ok')
    $('#apiKeyInput').value = ''
    await refreshState()
    syncSettingsForm()
    message.textContent = result.message
    message.classList.add('is-ok')
    toast(result.message)
  } catch (error) {
    message.textContent = error.message
    message.classList.add('is-error')
  } finally {
    setBusy(button, false)
  }
}

async function testProviderConnection() {
  const button = $('#testProvider')
  const message = $('#providerMessage')
  const body = { baseUrl: $('#baseUrlInput').value.trim(), model: $('#modelInput').value.trim() }
  const key = $('#apiKeyInput').value.trim()
  if (key) body.apiKey = key
  setBusy(button, true, '正在测试…')
  message.textContent = ''
  message.className = 'inline-message'
  try {
    const result = await api('/api/provider/test', { method: 'POST', body })
    message.textContent = result.message
    message.classList.add('is-ok')
  } catch (error) {
    message.textContent = error.message
    message.classList.add('is-error')
  } finally {
    setBusy(button, false)
  }
}

async function saveVision() {
  const button = $('#saveVision')
  const message = $('#visionMessage')
  const value = Boolean($('#visionToggle').checked)
  if (!button || !message) return
  setBusy(button, true, '正在保存…')
  message.textContent = ''
  message.className = 'inline-message'
  try {
    const next = await api('/api/settings', { method: 'PATCH', body: { vision: value } })
    acceptState(next)
    syncSettingsForm()
    const text = value ? '已启用画面文字提取，下一节课程开始生效。' : '已关闭画面文字提取，下一节课程开始生效。'
    message.textContent = text
    message.classList.add('is-ok')
    toast(text)
  } catch (error) {
    message.textContent = error.message
    message.classList.add('is-error')
  } finally {
    setBusy(button, false)
  }
}

async function saveVerification() {
  const button = $('#saveVerification')
  const message = $('#verificationMessage')
  const value = Boolean($('#verificationToggle').checked)
  if (!button || !message) return
  setBusy(button, true, '正在保存…')
  message.textContent = ''
  message.className = 'inline-message'
  try {
    const next = await api('/api/settings', { method: 'PATCH', body: { verification: value } })
    acceptState(next)
    syncSettingsForm()
    const text = value ? '已启用逐条证据核验，下一节课程开始生效。' : '已关闭逐条证据核验，下一节课程开始生效。'
    message.textContent = text
    message.classList.add('is-ok')
    toast(text)
  } catch (error) {
    message.textContent = error.message
    message.classList.add('is-error')
  } finally {
    setBusy(button, false)
  }
}

function vlmFormBody() {
  return {
    enabled: Boolean($('#vlmEnabled').checked),
    baseUrl: String($('#vlmBaseUrl').value || '').trim(),
    model: String($('#vlmModel').value || '').trim(),
    timeoutMs: Number($('#vlmTimeoutMs').value),
    maxFrames: Number($('#vlmMaxFrames').value),
  }
}

async function saveVlm() {
  const button = $('#saveVlm')
  const message = $('#vlmMessage')
  if (!button || !message) return
  const body = vlmFormBody()
  if (!Number.isInteger(body.timeoutMs) || body.timeoutMs < 1000 || body.timeoutMs > 300000) {
    message.textContent = '单帧超时请输入 1000 到 300000 之间的整数毫秒。'
    message.className = 'inline-message is-error'
    return
  }
  if (!Number.isInteger(body.maxFrames) || body.maxFrames < 1 || body.maxFrames > 12) {
    message.textContent = '每课最多解读帧数请输入 1 到 12 之间的整数。'
    message.className = 'inline-message is-error'
    return
  }
  setBusy(button, true, '正在保存…')
  message.textContent = ''
  message.className = 'inline-message'
  try {
    const next = await api('/api/local-vlm', { method: 'PUT', body })
    acceptState(next)
    syncSettingsForm()
    const text = body.enabled ? '本地 VLM 配置已保存；地址仅允许回环地址。' : '本地 VLM 已关闭。'
    message.textContent = text
    message.classList.add('is-ok')
    toast(text)
  } catch (error) {
    message.textContent = error.message
    message.classList.add('is-error')
  } finally {
    setBusy(button, false)
  }
}

async function testVlm() {
  const button = $('#testVlm')
  const message = $('#vlmMessage')
  if (!button || !message) return
  const body = vlmFormBody()
  setBusy(button, true, '正在测试…')
  message.textContent = ''
  message.className = 'inline-message'
  try {
    const result = await api('/api/local-vlm/test', { method: 'POST', body: { baseUrl: body.baseUrl, model: body.model, timeoutMs: body.timeoutMs } })
    const state = await api('/api/state')
    acceptState(state)
    syncSettingsForm()
    message.textContent = result.message || '本地 VLM 连接成功'
    message.classList.add('is-ok')
  } catch (error) {
    try {
      const state = await api('/api/state')
      acceptState(state)
      syncSettingsForm()
    } catch { /* ignore refresh errors */ }
    message.textContent = error.message
    message.classList.add('is-error')
  } finally {
    setBusy(button, false)
  }
}

async function saveAdvanced() {
  const button = $('#saveAdvanced')
  const message = $('#advancedMessage')
  const value = Number($('#stablePollsInput').value)
  if (!Number.isInteger(value) || value < 1 || value > 5) {
    message.textContent = '请输入 1 到 5 之间的整数。'
    message.className = 'inline-message is-error'
    return
  }
  setBusy(button, true, '正在保存…')
  try {
    acceptState(await api('/api/settings', { method: 'PATCH', body: { stablePolls: value } }))
    message.textContent = '连续确认次数已保存。'
    message.className = 'inline-message is-ok'
  } catch (error) {
    message.textContent = error.message
    message.className = 'inline-message is-error'
  } finally {
    setBusy(button, false)
  }
}

async function shutdown() {
  if (!window.confirm('退出后自动轮询和后台服务都会停止。正在生成的文档会先安全完成，未完成任务下次启动继续。确定退出？')) return
  try {
    await api('/api/shutdown', { method: 'POST', body: {} })
    $('#settingsDialog').close()
    stoppedManually = true
    clearTimeout(reconnectTimer)
    reconnectTimer = null
    closeEvents()
    connected = false
    stateStale = false
    appState = null
    $('#disconnected').hidden = false
    $('#disconnected strong').textContent = 'CourseTrace 后台已退出'
    $('#disconnected p').textContent = '可以从桌面 CourseTrace 快捷方式再次启动。'
    renderConnection()
  } catch (error) {
    toast(error.message, true)
  }
}

function askDelete(entry) {
  pendingDeleteId = entry.videoId
  $('#deleteTitle').textContent = `删除《${lessonDisplayTitle(entry.title, entry.part) || '这份笔记'}》？`
  $('#deleteDescription').textContent = `将删除“${entry.subject || '未分类'}”下的这条学习笔记及其 Word 文件，并重新整理对应学习手册。`
  $('#deleteError').hidden = true
  const dialog = $('#deleteDialog')
  if (!dialog.open) dialog.showModal()
}

async function confirmDelete() {
  if (!pendingDeleteId || deleteBusy) return
  const videoId = pendingDeleteId
  const button = $('#confirmDelete')
  deleteBusy = true
  button.disabled = true
  button.textContent = '正在删除…'
  try {
    const result = await api(`/api/notes/${encodeURIComponent(videoId)}`, { method: 'DELETE', body: {} })
    $('#deleteDialog').close()
    pendingDeleteId = null
    openSections.delete(videoId)
    if (selectedVideoId === videoId) selectedVideoId = null
    note = null
    renderedNote = null
    renderedNoteSignature = ''
    await refreshState()
    if (graphInitialized) {
      refreshGraphStatus()
      loadGraphOverview(graphQuery)
    }
    toast(result.message || '笔记已删除')
  } catch (error) {
    const message = $('#deleteError')
    message.textContent = error.message
    message.hidden = false
  } finally {
    deleteBusy = false
    button.disabled = false
    button.textContent = '确认删除'
  }
}

function renderAskInfo() {
  const info = $('#askKbInfo')
  if (!info || !appState) return
  const notes = Number(appState.kb?.notes ?? appState.stats?.notes ?? 0)
  const indexed = Number(appState.kb?.indexedNotes || 0)
  const indexedAt = appState.kb?.indexedAt
  if (!notes) {
    info.textContent = '知识库还没有已整理的笔记；先整理课程后再提问。'
  } else if (appState.kb?.error) {
    info.textContent = `知识库现有 ${notes} 篇笔记；本地检索索引暂不可用：${appState.kb.error}`
  } else {
    const parts = [`知识库现有 ${notes} 篇笔记`]
    if (indexedAt) parts.push(`索引上次更新 ${formatClock(indexedAt)}（${indexed} 篇）`)
    else parts.push('首次提问时会自动建立本地检索索引')
    parts.push('问答结果不会写入或修改笔记')
    info.textContent = parts.join(' · ')
  }
}

function setAskBadge(text, className = 'badge neutral') {
  const badge = $('#askBadge')
  if (!badge) return
  badge.textContent = text
  badge.className = className
}

function askStatusBadge(status, result = {}) {
  const map = {
    answered: ['已回答', 'badge'],
    insufficient_answer: ['依据不足', 'badge is-warn'],
    no_results: ['没有足够依据', 'badge is-warn'],
    no_notes: ['暂无笔记', 'badge neutral'],
    model_unavailable: ['未配置模型', 'badge is-warn'],
    index_failed: ['索引不可用', 'badge is-error'],
    failed: ['未完成', 'badge is-error'],
    busy: ['正在处理上一条', 'badge is-warn'],
  }
  const [text, cls] = map[status] || ['未完成', 'badge is-error']
  if (status === 'insufficient_answer') return [text, cls]
  void result
  return [text, cls]
}

function scrollToTurnSource(turn, index) {
  const card = turn.querySelector(`.source-card[data-index="${index}"]`)
  if (!card) return
  for (const other of turn.querySelectorAll('.source-card.is-focus')) other.classList.remove('is-focus')
  card.classList.add('is-focus')
  card.scrollIntoView({ behavior: 'smooth', block: 'center' })
}

function renderAnswerText(container, text, turn) {
  const source = String(text || '')
  const parts = source.split(/(\[\d{1,3}\])/g)
  for (const part of parts) {
    if (!part) continue
    const match = part.match(/^\[(\d{1,3})\]$/)
    const index = match ? Number(match[1]) : 0
    const hasCard = index && turn.querySelector(`.source-card[data-index="${index}"]`)
    if (hasCard) {
      const button = el('button', 'ask-cite', part)
      button.type = 'button'
      button.title = `定位到来源 [${index}]`
      button.addEventListener('click', () => scrollToTurnSource(turn, index))
      container.append(button)
    } else {
      container.append(document.createTextNode(part))
    }
  }
}

async function openAskSource(source) {
  if (!source || !source.videoId) return
  selectedVideoId = source.videoId
  note = null
  renderedNote = null
  renderedNoteSignature = ''
  if (Number.isInteger(source.sectionIndex) && source.sectionIndex >= 0) {
    const set = openSections.get(source.videoId) || new Set([0])
    set.add(source.sectionIndex)
    openSections.set(source.videoId, set)
  }
  render()
  await loadNote(source.videoId)
  await new Promise((resolve) => requestAnimationFrame(() => resolve()))
  const panel = document.querySelector('.summary-panel')
  if (panel) panel.scrollIntoView({ behavior: 'smooth', block: 'start' })
  if (Number.isInteger(source.sectionIndex) && source.sectionIndex >= 0) {
    const details = document.querySelectorAll('#noteSections details')[source.sectionIndex]
    if (details) {
      details.open = true
      details.classList.add('is-source-focus')
      details.scrollIntoView({ behavior: 'smooth', block: 'center' })
      setTimeout(() => details.classList.remove('is-source-focus'), 2600)
    }
  }
}

function buildSourceCard(source, turn) {
  const card = el('article', 'source-card')
  card.dataset.index = String(source.index)
  card.dataset.videoId = String(source.videoId || '')
  if (Number.isInteger(source.sectionIndex) && source.sectionIndex >= 0) card.dataset.sectionIndex = String(source.sectionIndex)
  card.tabIndex = 0
  const head = el('div', 'source-head')
  head.append(el('span', 'source-num', `[${source.index}]`))
  head.append(el('span', 'subject-tag', source.subject || '未分类'))
  const verifyCls = ['verified', 'partial', 'unsupported', 'unverified'].includes(source.verificationStatus) ? source.verificationStatus : 'unverified'
  head.append(el('span', `source-verify is-${verifyCls}`, source.verificationLabel || '尚未核验'))
  card.append(head)
  const open = el('button', 'source-open', `${source.title || '课程笔记'}${source.sectionTitle ? ' · ' + source.sectionTitle : ''}`)
  open.type = 'button'
  open.title = '打开对应笔记并定位到相关段落'
  open.addEventListener('click', (event) => { event.stopPropagation(); openAskSource(source) })
  card.append(open)
  const metaBits = [source.chunkKindLabel || '知识笔记']
  if (source.timeLabel) metaBits.push(`视频 ${source.timeLabel}`)
  if ((source.sourceLabels || []).length) metaBits.push(source.sourceLabels.join(' / '))
  card.append(el('div', 'source-meta', metaBits.join(' · ')))
  card.append(el('p', 'source-snippet', source.snippet || ''))
  card.addEventListener('click', () => openAskSource(source))
  card.addEventListener('keydown', (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openAskSource(source) } })
  void turn
  return card
}

function appendAskTurn(question, result) {
  const thread = $('#askThread')
  if (!thread) return
  const turn = el('article', 'ask-turn')
  askTurnSeq += 1
  const q = el('div', 'ask-q')
  q.append(el('span', 'ask-q-label', '问'))
  q.append(el('p', '', question))
  turn.append(q)

  const body = el('div', 'ask-a')
  const head = el('div', 'ask-a-head')
  const [badgeText, badgeClass] = askStatusBadge(result.status)
  head.append(el('span', badgeClass, badgeText))
  const elapsed = Number(result.durationMs)
  const metaBits = []
  if (Number.isFinite(elapsed) && elapsed > 0) metaBits.push(`${(elapsed / 1000).toFixed(elapsed < 1000 ? 1 : 0)} 秒`)
  if (result.retrieved) metaBits.push(`检索到 ${result.retrieved} 个相关片段`)
  if (result.model) metaBits.push(result.model)
  if (metaBits.length) head.append(el('span', 'ask-a-meta', metaBits.join(' · ')))
  body.append(head)

  let answerNode = null
  if (result.answer) {
    answerNode = el('p', 'ask-answer')
    body.append(answerNode)
  }
  if (result.conflict) {
    body.append(el('p', 'ask-warn', '不同笔记之间存在不一致的说法，回答已分别引用来源，请对照原笔记判断。'))
  }
  if (result.insufficient) {
    body.append(el('p', 'ask-warn', '根据现有课程笔记，依据不足以给出确定结论；以上仅列出最接近的相关内容。'))
  }
  if (result.status === 'no_notes' || result.status === 'no_results') {
    if (result.message) body.append(el('p', 'ask-warn', result.message))
  } else if (result.ok === false && result.message) {
    body.append(el('p', 'ask-warn is-error', result.message))
  }
  if ((result.caveats || []).length) {
    const list = el('ul', 'ask-caveats')
    for (const item of result.caveats) list.append(el('li', '', item))
    body.append(list)
  }
  if ((result.related || []).length) {
    body.append(el('p', 'ask-sources-title', '最接近的相关笔记：'))
    const list = el('ul', 'ask-related')
    for (const item of result.related) {
      const li = el('li')
      const b = el('button', '', `${item.subject || '未分类'} · ${item.title}${item.sectionTitle ? ' · ' + item.sectionTitle : ''}`)
      b.type = 'button'
      b.addEventListener('click', () => openAskSource({ videoId: item.videoId, sectionIndex: item.sectionIndex }))
      li.append(b)
      list.append(li)
    }
    body.append(list)
  }
  if ((result.sources || []).length) {
    body.append(el('p', 'ask-sources-title', `来源（${result.sources.length}）`))
    const cards = el('div', 'ask-sources')
    const sorted = [...result.sources].sort((a, b) => Number(a.index) - Number(b.index))
    for (const source of sorted) cards.append(buildSourceCard(source, turn))
    body.append(cards)
  }
  turn.append(body)
  if (answerNode) renderAnswerText(answerNode, result.answer, turn)
  thread.append(turn)
  if (result.answer || (result.sources || []).length || (result.related || []).length) {
    turn.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  }
}

async function submitAsk(event) {
  if (event) event.preventDefault()
  if (askPending) return
  const input = $('#askInput')
  const button = $('#askSubmit')
  const errorBox = $('#askError')
  if (!input || !button) return
  const question = String(input.value || '').trim()
  errorBox.hidden = true
  errorBox.textContent = ''
  if (question.length < 2) {
    errorBox.textContent = '请输入至少 2 个字的问题。'
    errorBox.hidden = false
    input.focus()
    return
  }
  if (question.length > 500) {
    errorBox.textContent = '问题过长，请控制在 500 字以内。'
    errorBox.hidden = false
    return
  }
  askPending = true
  setBusy(button, true, '正在检索并整理回答…')
  setAskBadge('检索中', 'badge is-busy')
  input.disabled = true
  try {
    const result = await api('/api/ask', { method: 'POST', body: { question, history: askHistory.slice(-3) } })
    appendAskTurn(question, result)
    if (result.status === 'answered' || result.status === 'insufficient_answer') {
      askHistory.push({ question, answer: String(result.answer || '').slice(0, 1200) })
      askHistory = askHistory.slice(-3)
      input.value = ''
    }
    const [badgeText, badgeClass] = askStatusBadge(result.status)
    setAskBadge(badgeText, badgeClass)
    if (result.ok === false && result.message) {
      errorBox.textContent = result.message
      errorBox.hidden = false
    }
    const clear = $('#askClear')
    if (clear) clear.hidden = !askHistory.length && !document.querySelector('#askThread .ask-turn')
  } catch (error) {
    errorBox.textContent = error.message || '提问失败，请稍后重试'
    errorBox.hidden = false
    setAskBadge('未完成', 'badge is-error')
  } finally {
    askPending = false
    setBusy(button, false)
    input.disabled = false
    input.focus()
  }
}

function clearAskThread() {
  askHistory = []
  const thread = $('#askThread')
  if (thread) thread.replaceChildren()
  const error = $('#askError')
  if (error) { error.hidden = true; error.textContent = '' }
  const clear = $('#askClear')
  if (clear) clear.hidden = true
  setAskBadge('待提问', 'badge neutral')
}

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag)
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value))
  return node
}

function graphVerifySpan(label, status) {
  const cls = ['verified', 'partial', 'unsupported', 'unverified'].includes(status) ? status : 'unverified'
  return el('span', `graph-verify is-${cls}`, label || '尚未核验')
}

function graphOriginSpan(edge) {
  const cls = edge.origin === 'explicit' ? 'explicit' : 'inferred'
  return el('span', `graph-origin is-${cls}`, edge.originLabel || (cls === 'explicit' ? '笔记明确提到' : 'AI 推断'))
}

function showGraphError(message) {
  const box = $('#graphError')
  if (!box) return
  box.textContent = message || ''
  box.hidden = !message
}

function renderGraphStatus(res) {
  const g = res?.graph || {}
  const badge = $('#graphBadge')
  const progress = $('#graphProgress')
  const buildBtn = $('#graphBuild')
  const building = Boolean(g.building)
  if (badge) {
    if (building) {
      badge.textContent = g.progress?.total ? `构建中 ${g.progress.done}/${g.progress.total}` : '构建中'
      badge.className = 'badge is-busy'
    } else if (g.error || res?.ok === false) {
      badge.textContent = g.nodes ? `已构建 ${g.nodes} 概念` : '构建失败'
      badge.className = g.nodes ? 'badge is-warn' : 'badge is-error'
    } else if (g.built || g.nodes) {
      badge.textContent = `已构建 ${g.nodes} 概念`
      badge.className = g.needsUpdate ? 'badge is-warn' : 'badge'
    } else {
      badge.textContent = '尚未构建'
      badge.className = 'badge neutral'
    }
  }
  if (buildBtn) {
    buildBtn.disabled = building || !connected
    buildBtn.classList.toggle('is-busy', building)
    buildBtn.textContent = building ? '正在构建…' : '构建 / 更新图谱'
  }
  if (progress) {
    if (building) {
      const p = g.progress || {}
      progress.textContent = `${p.message || '正在构建图谱…'}${p.total ? `（${p.done || 0}/${p.total}）` : ''}`
    } else if (g.error || res?.ok === false) {
      progress.textContent = g.builtAt ? `上次成功构建：${formatClock(g.builtAt)} · ${g.nodes || 0} 个概念 · ${g.edges || 0} 条关系` : '图谱尚未成功构建'
    } else if (g.built || g.nodes) {
      const pending = g.plan ? Number(g.plan.added || 0) + Number(g.plan.changed || 0) + Number(g.plan.deleted || 0) : 0
      progress.textContent = `共 ${g.nodes || 0} 个概念 · ${g.edges || 0} 条关系 · 已处理 ${g.processedNotes || 0} 篇笔记${g.builtAt ? ` · 上次构建 ${formatClock(g.builtAt)}` : ''}${g.needsUpdate ? ` · ${pending ? `${pending} 篇笔记有变化` : '笔记有变化'}，点击“构建 / 更新图谱”` : ''}`
    } else if (g.needsUpdate && g.plan) {
      const pending = Number(g.plan.added || 0) + Number(g.plan.changed || 0)
      progress.textContent = `有 ${pending} 篇笔记可以构建图谱；首次构建会调用已配置的文字模型。`
    } else {
      progress.textContent = '还没有知识图谱；点击“构建 / 更新图谱”开始。'
    }
  }
  if (g.error || res?.ok === false) showGraphError(`图谱错误：${g.error || res?.error || '未知错误'}`)
  else showGraphError('')
}

function scheduleGraphPoll() {
  clearTimeout(graphPollTimer)
  graphPollTimer = setTimeout(() => { graphPollTimer = null; refreshGraphStatus({ fromPoll: true }) }, 600)
}

async function refreshGraphStatus({ fromPoll = false } = {}) {
  try {
    const res = await api('/api/graph/status', { timeoutMs: 8000 })
    graphStatusData = res
    renderGraphStatus(res)
    const building = Boolean(res?.graph?.building)
    if (building) {
      graphBuildWasRunning = true
      scheduleGraphPoll()
      return
    }
    clearTimeout(graphPollTimer)
    graphPollTimer = null
    if (graphBuildWasRunning && !fromPoll) graphBuildWasRunning = true
    if (graphBuildWasRunning) {
      graphBuildWasRunning = false
      graphBuildPending = false
      await loadGraphOverview(graphQuery)
      if (res?.graph?.error) toast(`图谱构建失败：${res.graph.error}`, true)
      else toast('知识图谱已更新')
      if (graphSelectedId) await selectGraphConcept(graphSelectedId, { silent: true })
    }
  } catch (error) {
    clearTimeout(graphPollTimer)
    graphPollTimer = null
    if (!fromPoll) {
      const progress = $('#graphProgress')
      if (progress) progress.textContent = `图谱状态读取失败：${error.message}`
    }
  }
}

function graphSubjectsOf(node) {
  const list = (node?.subjects || []).map((item) => String(item || '').trim()).filter(Boolean)
  return list.length ? [...new Set(list)] : ['未分类']
}

function renderGraphSubjectTabs(subjects) {
  const box = $('#graphSubjectTabs')
  if (!box) return
  box.replaceChildren()
  if (!subjects || !subjects.length) {
    box.hidden = true
    return
  }
  box.hidden = false
  const totalNodes = subjects.reduce((sum, item) => sum + (Number(item.nodes) || 0), 0)
  const tabs = [{ name: '全部学科', value: '', count: totalNodes }, ...subjects.map((item) => ({ name: item.name, value: item.name, count: Number(item.nodes) || 0 }))]
  for (const tab of tabs) {
    const button = el('button', 'graph-subject-tab' + (graphSubject === tab.value ? ' is-active' : ''))
    button.type = 'button'
    button.dataset.subject = tab.value
    button.setAttribute('aria-pressed', graphSubject === tab.value ? 'true' : 'false')
    button.append(el('span', '', tab.name))
    button.append(el('small', '', String(tab.count)))
    button.addEventListener('click', () => {
      graphSubject = tab.value
      loadGraphOverview(graphQuery, graphSubject)
    })
    box.append(button)
  }
}

function renderGraphSubjectOverview(data) {
  const box = $('#graphSubjectOverview')
  if (!box) return
  box.replaceChildren()
  const subjects = Array.isArray(data?.subjects) ? data.subjects : []
  if (!subjects.length) { box.hidden = true; return }
  box.hidden = false
  box.append(el('p', 'graph-subject-intro', '图谱按学科大类分组展示：先选一个学科，再查看该学科内的概念关系图与证据；这样不会把不同学科的概念混在一张大图里。'))
  const grid = el('div', 'graph-subject-grid')
  for (const subject of subjects) {
    const card = el('button', 'graph-subject-card')
    card.type = 'button'
    card.dataset.subject = subject.name
    const head = el('div', 'graph-subject-card-head')
    head.append(el('strong', '', subject.name))
    head.append(el('span', 'graph-subject-card-counts', `${subject.nodes || 0} 个概念 · ${subject.edges || 0} 条关系`))
    card.append(head)
    const top = (subject.topConcepts || []).map((item) => item.name).filter(Boolean)
    if (top.length) card.append(el('div', 'graph-subject-card-top', `代表概念：${top.join('、')}`))
    if (Number(subject.unverified) > 0) card.append(el('div', 'graph-subject-card-top', `其中 ${subject.unverified} 个概念尚未核验或待核对，请以原笔记为准。`))
    card.append(el('span', 'graph-subject-card-go', '查看该学科的关系图 →'))
    card.addEventListener('click', () => {
      graphSubject = subject.name
      graphQuery = ''
      const input = $('#graphSearchInput')
      if (input) input.value = ''
      loadGraphOverview('', graphSubject)
    })
    grid.append(card)
  }
  box.append(grid)
}

function renderGraphList(nodes, { grouped = false } = {}) {
  const list = $('#graphList')
  if (!list) return
  list.replaceChildren()
  const ordered = grouped
    ? [...nodes].sort((a, b) => {
        const sa = graphSubjectsOf(a)[0]
        const sb = graphSubjectsOf(b)[0]
        return sa.localeCompare(sb, 'zh-Hans-CN') || (Number(b.edgeCount) + Number(b.occurrenceCount)) - (Number(a.edgeCount) + Number(a.occurrenceCount)) || a.name.localeCompare(b.name, 'zh-Hans-CN')
      })
    : nodes
  let lastGroup = ''
  for (const node of ordered) {
    if (grouped) {
      const group = graphSubjectsOf(node)[0]
      if (group !== lastGroup) {
        lastGroup = group
        list.append(el('p', 'graph-list-group', `${group}（${ordered.filter((n) => graphSubjectsOf(n)[0] === group).length}）`))
      }
    }
    const button = el('button', 'graph-list-item' + (graphSelectedId === node.id ? ' is-selected' : ''))
    button.type = 'button'
    button.dataset.id = node.id
    const title = el('div', 'graph-source-head')
    title.append(el('strong', '', node.name))
    title.append(graphVerifySpan(node.verificationLabel, node.verificationStatus))
    button.append(title)
    const bits = [node.definition || '暂无简短定义']
    if ((node.aliases || []).length) bits.push(`别名：${node.aliases.join('、')}`)
    button.append(el('span', '', bits.join(' · ')))
    button.append(el('span', '', `${(node.subjects || []).join('、') || '未分类'} · 出现 ${node.occurrenceCount} 处 · ${node.edgeCount || 0} 条关系`))
    button.addEventListener('click', () => selectGraphConcept(node.id))
    list.append(button)
  }
}

function renderGraphSvg(nodes, edges, meta = {}) {
  const box = $('#graphVisual')
  if (!box) return
  box.replaceChildren()
  if (!nodes.length) {
    box.append(el('p', 'graph-visual-hint', '当前筛选下没有可展示的概念。'))
    return
  }
  const MAX_VISUAL = 24
  const shown = nodes.slice(0, MAX_VISUAL)
  const shownIds = new Set(shown.map((node) => node.id))
  const visualEdges = edges.filter((edge) => shownIds.has(edge.from) && shownIds.has(edge.to)).slice(0, 80)
  const width = 960
  const count = shown.length
  const cols = count <= 1 ? 1 : count <= 4 ? 2 : count <= 9 ? 3 : count <= 16 ? 4 : 6
  const rows = Math.ceil(count / cols)
  const rowGap = 104
  const height = Math.max(280, 124 + Math.max(0, rows - 1) * rowGap + 34)
  const padX = 100
  const top = 66
  const colGap = Math.min(182, (width - padX * 2) / Math.max(1, cols - 1))
  const positions = new Map()
  shown.forEach((node, index) => {
    const row = Math.floor(index / cols)
    const col = index % cols
    const rowCount = row === rows - 1 && count % cols !== 0 ? count % cols : cols
    const x = width / 2 + (col - (rowCount - 1) / 2) * colGap
    const y = top + row * rowGap
    positions.set(node.id, { x, y })
  })
  const summaryBits = []
  if (meta.subject) summaryBits.push(`学科：${meta.subject}`)
  else if (!meta.query) summaryBits.push('全部学科')
  if (meta.query) summaryBits.push(`搜索：${meta.query}`)
  summaryBits.push(`${nodes.length} 个概念 · ${edges.length} 条关系`)
  if (Number(meta.totalNodes) > nodes.length) summaryBits.push(`共 ${meta.totalNodes} 个概念，当前展示最相关的 ${nodes.length} 个`)
  box.append(el('p', 'graph-visual-note', summaryBits.join(' · ')))
  if (nodes.length > MAX_VISUAL) {
    box.append(el('p', 'graph-visual-note', `图中仅展示关联最多的 ${MAX_VISUAL} 个概念，避免连线堆成一张网；其余概念可在下方列表和搜索中查看。`))
  }
  const svg = svgEl('svg', { viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': `概念关系图，共 ${shown.length} 个概念` })
  const defs = svgEl('defs')
  const marker = svgEl('marker', { id: 'graph-arrow', viewBox: '0 0 10 10', refX: '9', refY: '5', markerWidth: '6', markerHeight: '6', orient: 'auto-start-reverse' })
  marker.append(svgEl('path', { d: 'M 0 0 L 10 5 L 0 10 z', fill: '#8fa697' }))
  defs.append(marker)
  svg.append(defs)
  const edgeLayer = svgEl('g')
  for (const edge of visualEdges) {
    const a = positions.get(edge.from)
    const b = positions.get(edge.to)
    if (!a || !b) continue
    const line = svgEl('line', {
      x1: a.x.toFixed(1), y1: a.y.toFixed(1), x2: b.x.toFixed(1), y2: b.y.toFixed(1),
      class: `graph-edge is-${edge.origin === 'explicit' ? 'explicit' : 'inferred'}`,
      'data-from': edge.from, 'data-to': edge.to,
    })
    if (edge.directed) line.setAttribute('marker-end', 'url(#graph-arrow)')
    const tip = svgEl('title')
    tip.textContent = `${edge.fromName} → ${edge.toName} · ${edge.typeLabel} · ${edge.originLabel}`
    line.append(tip)
    edgeLayer.append(line)
  }
  const nodeLayer = svgEl('g')
  for (const node of shown) {
    const pos = positions.get(node.id)
    const group = svgEl('g', { class: `graph-node is-${node.verificationStatus || 'unverified'}${graphSelectedId === node.id ? ' is-selected' : ''}`, 'data-id': node.id, tabindex: '0', role: 'button' })
    group.append(svgEl('circle', { cx: pos.x.toFixed(1), cy: pos.y.toFixed(1), r: '20' }))
    const label = node.name.length > 10 ? node.name.slice(0, 9) + '…' : node.name
    const text = svgEl('text', { x: pos.x.toFixed(1), y: (pos.y + 32).toFixed(1) })
    text.textContent = label
    group.append(text)
    const tip = svgEl('title')
    tip.textContent = `${node.name}${(node.aliases || []).length ? `（别名：${node.aliases.join('、')}）` : ''} · ${node.verificationLabel || '尚未核验'}`
    group.append(tip)
    group.addEventListener('click', () => selectGraphConcept(node.id))
    group.addEventListener('keydown', (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); selectGraphConcept(node.id) } })
    nodeLayer.append(group)
  }
  svg.append(edgeLayer, nodeLayer)
  box.append(svg)
}

function highlightGraphSelection() {
  for (const node of document.querySelectorAll('#graphVisual .graph-node')) node.classList.toggle('is-selected', node.getAttribute('data-id') === graphSelectedId)
  for (const node of document.querySelectorAll('#graphList .graph-list-item')) node.classList.toggle('is-selected', node.dataset.id === graphSelectedId)
  for (const edge of document.querySelectorAll('#graphVisual .graph-edge')) {
    const active = Boolean(graphSelectedId) && (edge.dataset.from === graphSelectedId || edge.dataset.to === graphSelectedId)
    edge.classList.toggle('is-dim', Boolean(graphSelectedId) && !active)
  }
}

function renderGraphDetail(concept) {
  const box = $('#graphDetail')
  if (!box) return
  box.replaceChildren()
  if (!concept) {
    box.append(el('p', 'graph-detail-empty', '点击概念或关系，查看定义、别名、出现课程、证据片段与相邻关系。'))
    return
  }
  box.append(el('h3', '', concept.name))
  if ((concept.aliases || []).length) box.append(el('p', 'graph-detail-aliases', `别名：${concept.aliases.join('、')}`))
  box.append(el('p', 'graph-detail-def', concept.definition || '暂无简短定义。'))
  const meta = el('div', 'graph-detail-meta')
  for (const subject of concept.subjects || []) meta.append(el('span', 'subject-tag', subject))
  meta.append(graphVerifySpan(concept.verificationLabel, concept.verificationStatus))
  meta.append(el('span', '', `出现 ${concept.occurrenceCount} 处 · ${concept.videoCount} 篇笔记`))
  box.append(meta)
  if (concept.firstSeen?.videoId) {
    const first = concept.firstSeen
    box.append(el('p', 'graph-source-meta', `首次出现：${first.subject || '未分类'} · ${first.lessonTitle || ''}${first.sectionTitle ? ' · ' + first.sectionTitle : ''}${first.timeLabel ? ' · 视频 ' + first.timeLabel : ''}`))
  }

  box.append(el('h4', '', `相邻关系（${(concept.edges || []).length}）`))
  if (!(concept.edges || []).length) {
    box.append(el('p', 'graph-detail-empty', '暂无相邻关系。'))
  }
  for (const edge of concept.edges || []) {
    const card = el('div', 'graph-edge-card')
    const head = el('div', 'graph-edge-head')
    head.append(el('span', 'graph-edge-title', edge.sentence || `${edge.fromName} ${edge.typeLabel} ${edge.toName}`))
    card.append(head)
    const badges = el('div', 'graph-edge-meta')
    badges.append(el('span', '', edge.typeLabel || edge.type))
    badges.append(graphOriginSpan(edge))
    badges.append(el('span', '', `置信度：${edge.confidenceLabel || edge.confidence}`))
    badges.append(graphVerifySpan(edge.verificationLabel, edge.verificationStatus))
    card.append(badges)
    if (edge.description) card.append(el('p', 'graph-edge-desc', edge.description))
    const src = edge.source || {}
    card.append(el('p', 'graph-source-meta', `来源：${src.subject || '未分类'} · ${src.lessonTitle || ''}${src.sectionTitle ? ' · ' + src.sectionTitle : ''}${src.timeLabel ? ' · 视频 ' + src.timeLabel : ''}${(edge.evidenceIds || []).length ? ` · 证据 ${edge.evidenceIds.join('、')}` : ''}`))
    if (edge.quote) card.append(el('p', 'graph-source-quote', `引文：“${edge.quote}”`))
    const actions = el('div', 'graph-inline-actions')
    if (src.videoId) {
      const open = el('button', 'graph-mini-button', '打开对应笔记')
      open.type = 'button'
      open.addEventListener('click', () => openAskSource({ videoId: src.videoId, sectionIndex: Number.isInteger(src.sectionIndex) ? src.sectionIndex : null }))
      actions.append(open)
    }
    const ignore = el('button', 'graph-mini-button is-ignore', '忽略此关系')
    ignore.type = 'button'
    ignore.addEventListener('click', () => ignoreGraphItem('edge', edge.id))
    actions.append(ignore)
    card.append(actions)
    box.append(card)
  }

  box.append(el('h4', '', `出现课程与证据（${(concept.sources || []).length}）`))
  for (const source of (concept.sources || []).slice(0, 20)) {
    const card = el('div', 'graph-source-card')
    const head = el('div', 'graph-source-head')
    head.append(el('span', 'graph-source-title', `${source.lessonTitle || '课程'}${source.sectionTitle ? ' · ' + source.sectionTitle : ''}`))
    head.append(graphVerifySpan(source.verificationLabel, source.verificationStatus))
    card.append(head)
    card.append(el('div', 'graph-source-meta', `${source.subject || '未分类'}${source.timeLabel ? ` · 视频 ${source.timeLabel}` : ''}${(source.evidenceIds || []).length ? ` · 证据 ${source.evidenceIds.join('、')}` : ''}`))
    if (source.quote) card.append(el('p', 'graph-source-quote', source.quote))
    const actions = el('div', 'graph-inline-actions')
    const open = el('button', 'graph-mini-button', '打开对应笔记')
    open.type = 'button'
    open.addEventListener('click', () => openAskSource({ videoId: source.videoId, sectionIndex: Number.isInteger(source.sectionIndex) ? source.sectionIndex : null }))
    actions.append(open)
    card.append(actions)
    box.append(card)
  }
  if ((concept.sources || []).length > 20) box.append(el('p', 'graph-detail-empty', `另有 ${concept.sources.length - 20} 处出现记录未显示。`))
  highlightGraphSelection()
}

async function selectGraphConcept(id, { silent = false } = {}) {
  if (!id) return
  graphSelectedId = id
  highlightGraphSelection()
  if (!silent) {
    const box = $('#graphDetail')
    if (box) { box.replaceChildren(); box.append(el('p', 'graph-detail-empty', '正在读取概念详情…')) }
  }
  try {
    const res = await api(`/api/graph/concepts/${encodeURIComponent(id)}`, { timeoutMs: 8000 })
    if (graphSelectedId !== id) return
    if (!res?.ok || !res.concept) throw new Error(res?.error || '概念不存在')
    graphDetail = res.concept
    renderGraphDetail(res.concept)
  } catch (error) {
    if (graphSelectedId === id) {
      const box = $('#graphDetail')
      if (box) { box.replaceChildren(); box.append(el('p', 'graph-detail-empty', `读取概念失败：${error.message}`)) }
    }
  }
}

function renderGraphMerges(candidates) {
  const box = $('#graphMerges')
  if (!box) return
  box.replaceChildren()
  if (!(candidates || []).length) { box.hidden = true; return }
  box.hidden = false
  box.append(el('h3', '', `待确认的同名概念（${candidates.length}，未自动合并）`))
  for (const candidate of candidates) {
    const card = el('div', 'graph-merge-card')
    card.append(el('p', '', `${candidate.reason || '同名概念未自动合并'}`))
    for (const node of candidate.nodes || []) {
      card.append(el('p', '', `· ${node.name}（${(node.subjects || []).join('、') || '未分类'}）：${node.definition || '暂无定义'} · 出现 ${node.occurrenceCount} 处`))
    }
    const actions = el('div', 'graph-inline-actions')
    const ignore = el('button', 'graph-mini-button is-ignore', '忽略此候选')
    ignore.type = 'button'
    ignore.addEventListener('click', () => ignoreGraphItem('merge', candidate.key))
    actions.append(ignore)
    card.append(actions)
    box.append(card)
  }
}

function renderGraphOverview(data) {
  graphData = data
  if (data?.status) {
    graphStatusData = { ok: data.status.available !== false, graph: data.status }
    renderGraphStatus(graphStatusData)
  }
  if (typeof data?.query === 'string') graphQuery = data.query
  if (typeof data?.subject === 'string') graphSubject = data.subject
  if (Array.isArray(data?.subjects)) graphSubjects = data.subjects
  if (graphSubject && Array.isArray(data?.subjects) && data.subjects.length && !data.query
    && !data.subjects.some((item) => item.name === graphSubject)) {
    graphSubject = ''
  }
  const nodes = data?.nodes || []
  const edges = data?.edges || []
  renderGraphSubjectTabs(graphSubjects)
  renderGraphMerges(data?.mergeCandidates || [])
  const content = $('#graphContent')
  const overview = $('#graphSubjectOverview')
  const empty = $('#graphEmpty')
  const showDirectory = !data?.query && !graphSubject && graphSubjects.length > 0
  if (showDirectory) {
    if (content) content.hidden = true
    if (empty) empty.hidden = true
    renderGraphSubjectOverview(data)
    return
  }
  if (overview) overview.hidden = true
  if (!nodes.length) {
    if (content) content.hidden = true
    if (empty) {
      empty.hidden = false
      const title = $('#graphEmptyTitle')
      const text = $('#graphEmptyText')
      const total = Number(data?.stats?.nodes ?? graphStatusData?.graph?.nodes ?? 0)
      const q = data?.query || graphQuery
      if (q) {
        title.textContent = '没有找到匹配的概念'
        text.textContent = `没有匹配“${q}”的概念名或别名${graphSubject ? `（当前学科：${graphSubject}）` : ''}。可以换一个关键词、切换学科，或点击“显示全部”回到学科分类。`
      } else if (graphSubject) {
        title.textContent = '该学科暂无可显示概念'
        text.textContent = `学科“${graphSubject}”里没有可展示的概念，可能笔记刚被删除或图谱需要更新。`
      } else if (total > 0) {
        title.textContent = '暂无可显示的概念'
        text.textContent = '图谱中已有概念，但当前概览没有可展示的节点。'
      } else if (graphStatusData?.graph?.builtAt) {
        title.textContent = '图谱为空'
        text.textContent = '图谱已构建，但笔记中还没有抽取到有证据的概念。可以先确认笔记内容完整，再点击“构建 / 更新图谱”。'
      } else {
        title.textContent = '还没有知识图谱'
        text.textContent = '点击右上角“构建 / 更新图谱”，从已整理笔记中抽取概念与关系。首次构建会调用你已配置的文字模型，只发送每篇笔记所需片段。'
      }
    }
    return
  }
  if (content) content.hidden = false
  if (empty) empty.hidden = true
  const resultSubjects = new Set(nodes.flatMap((node) => graphSubjectsOf(node)))
  const mixedSearch = Boolean(data?.query && !graphSubject && resultSubjects.size > 1)
  if (mixedSearch) {
    const visual = $('#graphVisual')
    if (visual) {
      visual.replaceChildren()
      visual.append(el('p', 'graph-visual-hint', `找到 ${nodes.length} 个匹配概念，来自多个学科；已按学科分组显示在下方列表，点击学科标签可查看该学科的关系图。`))
    }
    renderGraphList(nodes, { grouped: true })
  } else {
    renderGraphSvg(nodes, edges, { subject: graphSubject, query: data?.query || '', totalNodes: Number(data?.totalNodes) || nodes.length })
    renderGraphList(nodes)
  }
  if (graphSelectedId && !nodes.some((n) => n.id === graphSelectedId)) {
    graphSelectedId = null
    graphDetail = null
    renderGraphDetail(null)
  } else {
    highlightGraphSelection()
  }
}

async function loadGraphOverview(query = graphQuery, subject = graphSubject) {
  const q = String(query ?? '').trim()
  const subj = String(subject ?? '').trim()
  graphQuery = q
  graphSubject = subj
  try {
    const params = new URLSearchParams({ q, limit: '120' })
    if (subj) params.set('subject', subj)
    const data = await api(`/api/graph/overview?${params.toString()}`, { timeoutMs: 10000 })
    if (!data?.ok) {
      showGraphError(data?.error || '图谱读取失败')
      renderGraphOverview({ ok: false, nodes: [], edges: [], query: q, subject: subj, subjects: graphSubjects, mergeCandidates: [], stats: data?.stats || {} })
      return
    }
    showGraphError('')
    renderGraphOverview(data)
  } catch (error) {
    showGraphError(`图谱读取失败：${error.message}`)
    if (!graphData) renderGraphOverview({ ok: false, nodes: [], edges: [], query: q, subject: subj, subjects: graphSubjects, mergeCandidates: [], stats: {} })
  }
}

async function buildGraphNow() {
  const errorBox = $('#graphError')
  showGraphError('')
  if (errorBox) errorBox.hidden = true
  try {
    const res = await api('/api/graph/build', { method: 'POST', body: { force: false } })
    if (!res?.ok) throw new Error(res?.error || '无法开始构建图谱')
    graphBuildPending = true
    graphBuildWasRunning = true
    pushGraphLocalProgress({ running: true, stage: 'preparing', total: 0, done: 0, message: res.message || '已开始构建图谱' })
    await refreshGraphStatus()
  } catch (error) {
    if (/正在构建/.test(error.message)) {
      graphBuildPending = true
      graphBuildWasRunning = true
      await refreshGraphStatus()
    } else {
      showGraphError(error.message)
      const progress = $('#graphProgress')
      if (progress) progress.textContent = `无法开始构建：${error.message}`
    }
  }
}

function pushGraphLocalProgress(progress) {
  const g = graphStatusData?.graph || {}
  graphStatusData = { ok: true, graph: { ...g, building: Boolean(progress.running), progress: { ...(g.progress || {}), ...progress } } }
  renderGraphStatus(graphStatusData)
}

async function ignoreGraphItem(kind, key) {
  try {
    const res = await api('/api/graph/ignore', { method: 'POST', body: { kind, key, ignored: true } })
    if (!res?.ok) throw new Error(res?.error || '忽略失败')
    toast(kind === 'merge' ? '已忽略这个合并候选' : '已忽略这条关系')
    if (graphStatusData?.graph) {
      graphStatusData = { ...graphStatusData, graph: { ...graphStatusData.graph, ...(res.graph || {}) } }
      renderGraphStatus(graphStatusData)
    }
    await loadGraphOverview(graphQuery)
    if (graphSelectedId) await selectGraphConcept(graphSelectedId, { silent: true })
  } catch (error) {
    toast(error.message, true)
  }
}

function graphSearchSubmit(event) {
  if (event) event.preventDefault()
  const input = $('#graphSearchInput')
  const q = String(input?.value || '').trim()
  loadGraphOverview(q)
}

function showStudyError(message) {
  const box = $('#studyError')
  if (!box) return
  box.textContent = message || ''
  box.hidden = !message
}

function setStudyRatingDisabled(disabled) {
  for (const button of document.querySelectorAll('.study-rate')) button.disabled = Boolean(disabled)
}

function renderStudyStatus(study) {
  if (!study) return
  const g = study.generate || {}
  const total = Number(study.totalCards) || 0
  const badge = $('#studyBadge')
  if (badge) {
    if (g.running) {
      badge.textContent = g.total ? `生成题目 ${g.done || 0}/${g.total}` : '生成题目中'
      badge.className = 'badge is-busy'
    } else if (total === 0) {
      badge.textContent = '暂无卡片'
      badge.className = 'badge neutral'
    } else if (Number(study.queueCount) > 0) {
      badge.textContent = `待复习 ${study.queueCount}`
      badge.className = 'badge is-warn'
    } else {
      badge.textContent = '今日已清空'
      badge.className = 'badge'
    }
  }
  const setText = (selector, text) => { const node = $(selector); if (node) node.textContent = String(text) }
  setText('#studyDueCount', study.dueCount || 0)
  setText('#studyOverdueText', Number(study.overdueCount) > 0 ? `其中逾期 ${study.overdueCount} 张` : '无逾期')
  setText('#studyNewCount', study.newAvailable || 0)
  setText('#studyNewText', `今日剩余名额 ${study.newRemainingToday ?? 0} / ${study.newPerDay ?? 0}`)
  setText('#studyDoneToday', study.todayReviewed || 0)
  setText('#studyTotalText', `累计 ${study.totalReviews || 0} 次`)
  setText('#studyStreak', study.streakDays || 0)
  setText('#studyLimits', `FSRS ${study.fsrsVersion || 'FSRS-5'} · 新卡 ${study.newDoneToday || 0}/${study.newPerDay ?? 0} · 复习 ${study.reviewDoneToday || 0}/${study.reviewsPerDay ?? 0} · 暂停 ${study.pausedCards || 0} · 失效 ${study.expiredCards || 0}`)
  const newInput = $('#studyNewPerDay')
  if (newInput && document.activeElement !== newInput) newInput.value = String(study.newPerDay ?? 20)
  const reviewInput = $('#studyReviewsPerDay')
  if (reviewInput && document.activeElement !== reviewInput) reviewInput.value = String(study.reviewsPerDay ?? 100)
  const progress = $('#studyProgress')
  if (progress) {
    if (g.running) progress.textContent = `${g.message || '正在生成题目…'}${g.total ? `（${g.done || 0}/${g.total}）` : ''}`
    else if (g.error) progress.textContent = 'AI 题目生成失败，已有卡片与复习进度保持不变。'
    else if (g.stage === 'done' && g.message) progress.textContent = g.message
    else progress.textContent = `FSRS ${study.fsrsVersion || 'FSRS-5'} · 复习数据仅保存在本机 data\\study.sqlite。`
  }
  const errorBox = $('#studyError')
  if (errorBox) {
    if (g.error) showStudyError(`AI 题目生成失败：${g.error}`)
    else if (/^AI 题目生成失败/.test(errorBox.textContent || '')) showStudyError('')
  }
  const generateBtn = $('#studyGenerate')
  if (generateBtn) generateBtn.disabled = Boolean(g.running)
  const generateAiBtn = $('#studyGenerateAi')
  if (generateAiBtn) generateAiBtn.disabled = Boolean(g.running)
  const startBtn = $('#studyStart')
  if (startBtn) startBtn.disabled = Boolean(g.running) || studySessionActive || Number(study.queueCount || 0) === 0
  const stopBtn = $('#studyStop')
  if (stopBtn) stopBtn.hidden = !studySessionActive
  const empty = $('#studyEmpty')
  if (empty) empty.hidden = !(total === 0 && !studySessionActive)
}

async function loadStudyStatus({ fromPoll = false } = {}) {
  try {
    const res = await api('/api/study/status', { timeoutMs: 8000 })
    if (!res?.ok) throw new Error(res?.error || '读取复习状态失败')
    const next = res.study || {}
    const wasGenerating = studyGenerateWasRunning
    studyStatus = next
    studyGenerateWasRunning = Boolean(next.generate?.running)
    renderStudyStatus(next)
    clearTimeout(studyPollTimer)
    studyPollTimer = null
    if (studyGenerateWasRunning) {
      studyPollTimer = setTimeout(() => { studyPollTimer = null; loadStudyStatus({ fromPoll: true }) }, 600)
    } else if (wasGenerating) {
      if (next.generate?.error) {
        showStudyError(`AI 题目生成失败：${next.generate.error}`)
        toast('AI 题目生成失败，已有卡片未改变', true)
      } else if (next.generate?.message) {
        toast(next.generate.message)
      }
      if (studyManageOpen) loadStudyCards()
    }
    return next
  } catch (error) {
    clearTimeout(studyPollTimer)
    studyPollTimer = null
    if (!fromPoll) showStudyError(`读取复习状态失败：${error.message}`)
    return null
  }
}

async function loadStudyInitial() {
  const progress = $('#studyProgress')
  if (progress) progress.textContent = '正在读取复习状态…'
  await loadStudyStatus()
}

function studyCardMetaNode(card) {
  const meta = el('div', 'study-card-meta')
  meta.append(graphVerifySpan(card.verificationLabel, card.verificationStatus))
  const bits = [card.sourceTypeLabel || '知识卡片', card.subject || '未分类', card.lessonTitle || '']
  if (card.sectionTitle) bits.push(card.sectionTitle)
  if (card.timeLabel) bits.push(`视频 ${card.timeLabel}`)
  if ((card.evidenceIds || []).length) bits.push(`证据 ${card.evidenceIds.join('、')}`)
  if (card.warning) bits.push(card.warning)
  meta.append(el('span', '', bits.filter(Boolean).join(' · ')))
  return meta
}

function renderStudyCard() {
  if (!studySessionActive) return
  if (studyIndex >= studyQueue.length) { finishStudySession(); return }
  const card = studyQueue[studyIndex]
  studyCurrent = card
  studyCurrentDetail = null
  studyAnswerShown = false
  const session = $('#studySession')
  if (session) session.hidden = false
  const summary = $('#studySummary')
  if (summary) summary.hidden = true
  $('#studySessionProgress').textContent = `第 ${studyIndex + 1} / ${studyQueue.length} 张`
  const kindNode = $('#studySessionKind')
  if (kindNode) {
    kindNode.textContent = card.queueKind === 'new' ? '新卡' : card.queueKind === 'overdue' ? '逾期复习' : '到期复习'
    kindNode.className = card.queueKind === 'overdue' ? 'badge is-warn' : card.queueKind === 'due' ? 'badge' : 'badge neutral'
  }
  $('#studyQuestion').textContent = card.question || ''
  const meta = $('#studyCardMeta')
  meta.replaceChildren()
  meta.append(studyCardMetaNode(card))
  const reveal = $('#studyReveal')
  if (reveal) { reveal.hidden = false; reveal.disabled = false; reveal.textContent = '显示答案' }
  const answerBox = $('#studyAnswerBox')
  if (answerBox) answerBox.hidden = true
  $('#studyAnswer').textContent = ''
  $('#studyAnswerMeta').replaceChildren()
  setStudyRatingDisabled(true)
  const pauseBtn = $('#studyPauseCurrent')
  if (pauseBtn) pauseBtn.disabled = false
  const deleteBtn = $('#studyDeleteCurrent')
  if (deleteBtn) deleteBtn.disabled = false
  showStudyError('')
}

async function revealStudyAnswer() {
  if (!studyCurrent || studyAnswerShown || studyReviewBusy) return
  const button = $('#studyReveal')
  button.disabled = true
  button.textContent = '读取答案…'
  try {
    const res = await api(`/api/study/cards/${encodeURIComponent(studyCurrent.id)}`, { timeoutMs: 8000 })
    if (!res?.ok || !res.card) throw new Error(res?.error || '卡片不存在')
    if (!studyCurrent || res.card.id !== studyCurrent.id) return
    studyCurrentDetail = res.card
    studyAnswerShown = true
    $('#studyAnswer').textContent = res.card.answer || ''
    const meta = $('#studyAnswerMeta')
    meta.replaceChildren()
    meta.append(graphVerifySpan(res.card.verificationLabel, res.card.verificationStatus))
    const bits = [res.card.sourceTypeLabel || '知识卡片', `${res.card.subject || '未分类'} · ${res.card.lessonTitle || ''}${res.card.sectionTitle ? ' · ' + res.card.sectionTitle : ''}`]
    if (res.card.timeLabel) bits.push(`视频 ${res.card.timeLabel}`)
    if ((res.card.evidenceIds || []).length) bits.push(`证据 ${res.card.evidenceIds.join('、')}`)
    if (res.card.warning) bits.push(res.card.warning)
    meta.append(el('span', '', bits.filter(Boolean).join(' · ')))
    button.hidden = true
    button.textContent = '显示答案'
    const answerBox = $('#studyAnswerBox')
    if (answerBox) answerBox.hidden = false
    setStudyRatingDisabled(false)
  } catch (error) {
    showStudyError(`读取答案失败：${error.message}`)
    if (button) { button.disabled = false; button.textContent = '显示答案' }
  }
}

async function submitStudyRating(rating) {
  if (!studyCurrent || studyReviewBusy || !studyAnswerShown) return
  studyReviewBusy = true
  setStudyRatingDisabled(true)
  const pauseBtn = $('#studyPauseCurrent')
  if (pauseBtn) pauseBtn.disabled = true
  const deleteBtn = $('#studyDeleteCurrent')
  if (deleteBtn) deleteBtn.disabled = true
  showStudyError('')
  try {
    const res = await api('/api/study/review', { method: 'POST', body: { cardId: studyCurrent.id, rating } })
    if (!res?.ok) throw new Error(res?.error || '保存评分失败')
    studySessionStats.reviewed += 1
    studySessionStats.ratings[rating] = (studySessionStats.ratings[rating] || 0) + 1
    if (res.study) {
      studyStatus = res.study
      renderStudyStatus(res.study)
    }
    studyIndex += 1
    studyReviewBusy = false
    renderStudyCard()
  } catch (error) {
    studyReviewBusy = false
    showStudyError(error.message)
    setStudyRatingDisabled(false)
    if (pauseBtn) pauseBtn.disabled = false
    if (deleteBtn) deleteBtn.disabled = false
  }
}

function renderStudySummary(title, stats) {
  const box = $('#studySummary')
  if (!box) return
  box.hidden = false
  box.replaceChildren()
  box.append(el('strong', '', title))
  const r = stats.ratings || {}
  box.append(el('p', '', `重来 ${r[1] || 0} · 困难 ${r[2] || 0} · 良好 ${r[3] || 0} · 简单 ${r[4] || 0}`))
}

function finishStudySession() {
  const stats = { ...studySessionStats, ratings: { ...studySessionStats.ratings } }
  studySessionActive = false
  studyCurrent = null
  studyCurrentDetail = null
  studyAnswerShown = false
  const session = $('#studySession')
  if (session) session.hidden = true
  const stopBtn = $('#studyStop')
  if (stopBtn) stopBtn.hidden = true
  renderStudySummary(`本次复习完成：共复习 ${stats.reviewed} 张`, stats)
  const startBtn = $('#studyStart')
  if (startBtn) startBtn.disabled = true
  loadStudyStatus().then(() => {
    if (startBtn && studyStatus) startBtn.disabled = Boolean(studyStatus.generate?.running) || Number(studyStatus.queueCount || 0) === 0
  }).catch(() => {})
}

function stopStudySession() {
  if (!studySessionActive) return
  const stats = { ...studySessionStats, ratings: { ...studySessionStats.ratings } }
  studySessionActive = false
  studyCurrent = null
  studyCurrentDetail = null
  studyAnswerShown = false
  const session = $('#studySession')
  if (session) session.hidden = true
  const stopBtn = $('#studyStop')
  if (stopBtn) stopBtn.hidden = true
  renderStudySummary(`已结束本次会话：已复习 ${stats.reviewed} 张`, stats)
  loadStudyStatus()
}

async function startStudySession() {
  if (studySessionActive) return
  showStudyError('')
  const startBtn = $('#studyStart')
  if (startBtn) startBtn.disabled = true
  try {
    const res = await api('/api/study/due', { timeoutMs: 10000 })
    if (!res?.ok) throw new Error(res?.error || '读取到期卡片失败')
    if (res.study) { studyStatus = res.study; renderStudyStatus(res.study) }
    studyQueue = Array.isArray(res.cards) ? res.cards : []
    if (!studyQueue.length) {
      if (startBtn) startBtn.disabled = false
      toast('现在没有到期或可学的新卡片', false)
      const progress = $('#studyProgress')
      if (progress) progress.textContent = '现在没有到期或可学的新卡片；可以等待下一次到期、调整每日上限或生成更多卡片。'
      return
    }
    studyIndex = 0
    studySessionStats = { reviewed: 0, ratings: { 1: 0, 2: 0, 3: 0, 4: 0 } }
    studySessionActive = true
    const summary = $('#studySummary')
    if (summary) summary.hidden = true
    renderStudyCard()
  } catch (error) {
    if (startBtn) startBtn.disabled = false
    showStudyError(error.message)
  }
}

async function pauseCurrentStudyCard() {
  if (!studyCurrent || studyReviewBusy) return
  try {
    const res = await api(`/api/study/cards/${encodeURIComponent(studyCurrent.id)}/pause`, { method: 'POST', body: { paused: true } })
    if (!res?.ok) throw new Error(res?.error || '暂停失败')
    if (res.study) { studyStatus = res.study; renderStudyStatus(res.study) }
    toast('已暂停此卡，可在“查看暂停 / 失效卡片”中恢复')
    studyIndex += 1
    renderStudyCard()
    if (studyManageOpen) loadStudyCards()
  } catch (error) { showStudyError(error.message) }
}

async function deleteCurrentStudyCard() {
  if (!studyCurrent || studyReviewBusy) return
  try {
    const res = await api(`/api/study/cards/${encodeURIComponent(studyCurrent.id)}`, { method: 'DELETE', body: {} })
    if (!res?.ok) throw new Error(res?.error || '删除失败')
    if (res.study) { studyStatus = res.study; renderStudyStatus(res.study) }
    toast('已标记为不再复习，并删除了这张卡片')
    studyIndex += 1
    renderStudyCard()
    if (studyManageOpen) loadStudyCards()
  } catch (error) { showStudyError(error.message) }
}

function openCurrentStudyNote() {
  const card = studyCurrentDetail || studyCurrent
  if (!card) return
  openAskSource({ videoId: card.videoId, sectionIndex: Number.isInteger(card.sectionIndex) ? card.sectionIndex : null })
}

async function saveStudySettings(event) {
  if (event) event.preventDefault()
  const message = $('#studySettingsMessage')
  const newPerDay = Number($('#studyNewPerDay')?.value)
  const reviewsPerDay = Number($('#studyReviewsPerDay')?.value)
  if (!Number.isInteger(newPerDay) || newPerDay < 0 || newPerDay > 500 || !Number.isInteger(reviewsPerDay) || reviewsPerDay < 0 || reviewsPerDay > 500) {
    if (message) { message.textContent = '每日上限请输入 0 到 500 的整数。'; message.className = 'inline-message is-error' }
    return
  }
  try {
    const res = await api('/api/study/settings', { method: 'PATCH', body: { newPerDay, reviewsPerDay } })
    if (!res?.ok) throw new Error(res?.error || '保存失败')
    if (res.study) { studyStatus = res.study; renderStudyStatus(res.study) }
    if (message) { message.textContent = '每日上限已保存。'; message.className = 'inline-message is-ok' }
    toast('每日新卡与复习上限已保存')
  } catch (error) {
    if (message) { message.textContent = error.message; message.className = 'inline-message is-error' }
  }
}

async function generateStudyCards(mode) {
  if (studyStatus?.generate?.running) return
  showStudyError('')
  const generateBtn = $('#studyGenerate')
  const generateAi = $('#studyGenerateAi')
  const progress = $('#studyProgress')
  if (generateBtn) generateBtn.disabled = true
  if (generateAi) generateAi.disabled = true
  try {
    if (mode === 'local') {
      if (progress) progress.textContent = '正在从笔记生成复习卡片（使用已有复习题与已核验知识点，不调用模型）…'
      const res = await api('/api/study/cards/generate', { method: 'POST', body: { mode: 'local' } })
      if (!res?.ok) throw new Error(res?.error || '生成卡片失败')
      if (res.study) { studyStatus = res.study; renderStudyStatus(res.study) }
      const r = res.result || {}
      const msg = `已生成 ${r.created || 0} 张，更新 ${r.updated || 0} 张${r.skipped ? `，跳过 ${r.skipped} 个无依据候选`: ''}`
      if (progress) progress.textContent = msg
      toast(msg)
      if (studyManageOpen) loadStudyCards()
    } else {
      if (progress) progress.textContent = '正在准备 AI 补充题目…'
      const res = await api('/api/study/cards/generate', { method: 'POST', body: { mode: 'ai' } })
      if (!res?.ok) throw new Error(res?.error || '无法开始生成 AI 题目')
      studyGenerateWasRunning = true
      if (res.study) { studyStatus = res.study; renderStudyStatus(res.study) }
      await loadStudyStatus()
      if (studyManageOpen) loadStudyCards()
    }
  } catch (error) {
    showStudyError(error.message)
    if (progress) progress.textContent = `生成失败：${error.message}`
  } finally {
    const running = Boolean(studyStatus?.generate?.running)
    if (generateBtn) generateBtn.disabled = running
    if (generateAi) generateAi.disabled = running
  }
}

function renderStudyCardsList(cards) {
  const list = $('#studyCardsList')
  if (!list) return
  list.replaceChildren()
  if (!cards.length) {
    list.append(el('p', 'graph-detail-empty', '没有暂停或来源失效的卡片。'))
    return
  }
  for (const card of cards) {
    const item = el('div', 'study-card-item')
    item.append(el('p', '', card.question))
    const bits = [card.paused ? '已暂停' : '', card.expired ? `来源失效：${card.expiredReason || '原笔记不可用'}` : '', card.verificationLabel || '尚未核验', `${card.subject || '未分类'} · ${card.lessonTitle || ''}${card.sectionTitle ? ' · ' + card.sectionTitle : ''}`]
    item.append(el('p', 'graph-source-meta', bits.filter(Boolean).join(' · ')))
    const actions = el('div', 'graph-inline-actions')
    if (card.paused && !card.expired) {
      const resume = el('button', 'graph-mini-button', '恢复复习')
      resume.type = 'button'
      resume.addEventListener('click', () => resumeStudyCard(card.id))
      actions.append(resume)
    }
    const del = el('button', 'graph-mini-button is-ignore', '删除卡片')
    del.type = 'button'
    del.addEventListener('click', () => deleteStudyCardById(card.id))
    actions.append(del)
    item.append(actions)
    list.append(item)
  }
}

async function loadStudyCards() {
  try {
    const res = await api('/api/study/cards?filter=inactive&limit=200', { timeoutMs: 8000 })
    if (!res?.ok) throw new Error(res?.error || '读取卡片失败')
    if (res.study) { studyStatus = res.study; renderStudyStatus(res.study) }
    renderStudyCardsList(res.cards || [])
  } catch (error) { showStudyError(error.message) }
}

async function resumeStudyCard(id) {
  try {
    const res = await api(`/api/study/cards/${encodeURIComponent(id)}/pause`, { method: 'POST', body: { paused: false } })
    if (!res?.ok) throw new Error(res?.error || '恢复失败')
    if (res.study) { studyStatus = res.study; renderStudyStatus(res.study) }
    toast('已恢复这张卡片')
    loadStudyCards()
  } catch (error) { showStudyError(error.message) }
}

async function deleteStudyCardById(id) {
  try {
    const res = await api(`/api/study/cards/${encodeURIComponent(id)}`, { method: 'DELETE', body: {} })
    if (!res?.ok) throw new Error(res?.error || '删除失败')
    if (res.study) { studyStatus = res.study; renderStudyStatus(res.study) }
    toast('已删除这张卡片')
    loadStudyCards()
  } catch (error) { showStudyError(error.message) }
}

function toggleStudyManage() {
  studyManageOpen = !studyManageOpen
  const box = $('#studyCards')
  if (box) box.hidden = !studyManageOpen
  if (studyManageOpen) loadStudyCards()
}

function bind() {
  $('#enabledToggle').addEventListener('change', toggleEnabled)
  $('#settingsButton').addEventListener('click', openSettings)
  $('#bannerSetup').addEventListener('click', openSettings)
  $('#closeSettings').addEventListener('click', () => $('#settingsDialog').close())
  $('#settingsDialog').addEventListener('click', (event) => { if (event.target === $('#settingsDialog')) $('#settingsDialog').close() })
  $('#settingsForm').addEventListener('submit', (event) => event.preventDefault())
  $('#intervalInput').addEventListener('input', () => {
    intervalDirty = true
    $('#intervalError').hidden = true
    $('#intervalSave').disabled = false
    for (const b of document.querySelectorAll('.chip-button')) b.classList.toggle('is-selected', Number(b.dataset.seconds) === Number($('#intervalInput').value))
  })
  $('#intervalInput').addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); saveInterval($('#intervalInput').value) } })
  $('#intervalForm').addEventListener('submit', (event) => { event.preventDefault(); saveInterval($('#intervalInput').value) })
  for (const b of document.querySelectorAll('.chip-button')) b.addEventListener('click', () => { $('#intervalInput').value = b.dataset.seconds; intervalDirty = true; saveInterval(b.dataset.seconds) })
  $('#pollNow').addEventListener('click', pollNow)
  $('#retryButton').addEventListener('click', retryJob)
  $('#saveProvider').addEventListener('click', saveProvider)
  $('#testProvider').addEventListener('click', testProviderConnection)
  $('#saveAdvanced').addEventListener('click', saveAdvanced)
  $('#saveVision').addEventListener('click', saveVision)
  $('#saveVlm').addEventListener('click', saveVlm)
  $('#testVlm').addEventListener('click', testVlm)
  $('#saveVerification').addEventListener('click', saveVerification)
  $('#shutdownButton').addEventListener('click', shutdown)
  $('#cancelDelete').addEventListener('click', () => { if (!deleteBusy) $('#deleteDialog').close() })
  $('#confirmDelete').addEventListener('click', confirmDelete)
  $('#reconnectButton').addEventListener('click', () => window.location.reload())
  const askForm = $('#askForm')
  if (askForm) askForm.addEventListener('submit', submitAsk)
  const askClear = $('#askClear')
  if (askClear) askClear.addEventListener('click', clearAskThread)
  const graphForm = $('#graphSearchForm')
  if (graphForm) graphForm.addEventListener('submit', graphSearchSubmit)
  const graphBuild = $('#graphBuild')
  if (graphBuild) graphBuild.addEventListener('click', buildGraphNow)
  const graphReset = $('#graphReset')
  if (graphReset) graphReset.addEventListener('click', () => { const input = $('#graphSearchInput'); if (input) input.value = ''; graphSubject = ''; graphQuery = ''; loadGraphOverview('', '') })
  const studyStart = $('#studyStart')
  if (studyStart) studyStart.addEventListener('click', startStudySession)
  const studyStop = $('#studyStop')
  if (studyStop) studyStop.addEventListener('click', stopStudySession)
  const studyRefresh = $('#studyRefresh')
  if (studyRefresh) studyRefresh.addEventListener('click', () => { loadStudyStatus(); if (studyManageOpen) loadStudyCards() })
  const studyManage = $('#studyManage')
  if (studyManage) studyManage.addEventListener('click', toggleStudyManage)
  const studySettingsForm = $('#studySettingsForm')
  if (studySettingsForm) studySettingsForm.addEventListener('submit', saveStudySettings)
  const studyGenerate = $('#studyGenerate')
  if (studyGenerate) studyGenerate.addEventListener('click', () => generateStudyCards('local'))
  const studyGenerateAi = $('#studyGenerateAi')
  if (studyGenerateAi) studyGenerateAi.addEventListener('click', () => generateStudyCards('ai'))
  const studyReveal = $('#studyReveal')
  if (studyReveal) studyReveal.addEventListener('click', revealStudyAnswer)
  const studyPauseCurrent = $('#studyPauseCurrent')
  if (studyPauseCurrent) studyPauseCurrent.addEventListener('click', pauseCurrentStudyCard)
  const studyDeleteCurrent = $('#studyDeleteCurrent')
  if (studyDeleteCurrent) studyDeleteCurrent.addEventListener('click', deleteCurrentStudyCard)
  const studyOpenNote = $('#studyOpenNote')
  if (studyOpenNote) studyOpenNote.addEventListener('click', openCurrentStudyNote)
  const studyCardsRefresh = $('#studyCardsRefresh')
  if (studyCardsRefresh) studyCardsRefresh.addEventListener('click', loadStudyCards)
  for (const button of document.querySelectorAll('.study-rate')) {
    button.addEventListener('click', () => submitStudyRating(Number(button.dataset.rating)))
  }
  document.addEventListener('visibilitychange', resumeSync)
  window.addEventListener('focus', resumeSync)
  window.addEventListener('online', resumeSync)
  window.addEventListener('pageshow', resumeSync)
  window.addEventListener('beforeunload', () => {
    clearTimeout(reconnectTimer)
    closeEvents()
  })
}

bind()
setInterval(() => { updateCountdown(); updateElapsed(); monitorConnection() }, 250)
refreshState().then(connect)
