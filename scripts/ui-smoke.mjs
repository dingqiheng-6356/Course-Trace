// 真实 Chrome（无头）对正在运行的本地页面做一次交互冒烟测试。会临时切换开关和
// 轮询间隔，结束后恢复为 10 秒与开启状态。不读取或填写模型 API Key。
// 设置 COURSETRACE_SMOKE_ASK=1 时会在隔离测试里额外提交一个知识库问题并验证来源跳转；
// 默认不提问，避免在真实用户环境里消耗模型调用。
// 设置 COURSETRACE_SMOKE_STREAM=1 时会在隔离测试里触发一节无字幕课程的流式音频识别，
// 验证转写进行中页面已出现增量草稿，并经由 gate 文件控制假转写器继续。
import { spawn, execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'

const chrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const base = process.env.COURSETRACE_URL || 'http://127.0.0.1:8787'
const shotDir = process.env.COURSETRACE_SMOKE_DIR || join(process.cwd(), 'data')
mkdirSync(shotDir, { recursive: true })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitState(predicate, timeoutMs = 4000) {
  const until = Date.now() + timeoutMs
  let value
  while (Date.now() < until) {
    value = await (await fetch(base + '/api/state')).json()
    if (predicate(value)) return value
    await sleep(120)
  }
  return value
}
const profile = mkdtempSync(join(tmpdir(), 'coursetrace-ui-'))
const free = await new Promise((resolve, reject) => {
  const s = createServer()
  s.once('error', reject)
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
})
const child = spawn(chrome, ['--headless=new', `--remote-debugging-port=${free}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-gpu', '--no-sandbox', '--window-size=1280,1100', 'about:blank'], { stdio: 'ignore', windowsHide: true })

async function waitJson(path) {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`http://127.0.0.1:${free}${path}`); if (r.ok) return await r.json() } catch { /* wait */ }
    await sleep(200)
  }
  throw new Error('Chrome DevTools 未就绪')
}

let ws
try {
  const targets = await waitJson('/json/list')
  const page = targets.find((t) => t.type === 'page')
  ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
  let seq = 0
  const pending = new Map()
  const exceptions = []
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data)
    if (msg.id) { const p = pending.get(msg.id); if (p) { pending.delete(msg.id); msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result) } }
    else if (msg.method === 'Runtime.exceptionThrown') exceptions.push(msg.params.exceptionDetails?.text || 'runtime exception')
  }
  const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })) })
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || '页面脚本异常')
    return result.result.value
  }
  await send('Page.enable'); await send('Runtime.enable')
  await send('Page.navigate', { url: base + '/' })
  let initial
  for (let i = 0; i < 50; i++) {
    await sleep(300)
    initial = await evaluate(`({title:document.title, connected:document.querySelector('#connectionLabel').textContent, interval:document.querySelector('#intervalInput').value, note:document.querySelector('#noteTitle').textContent, cards:document.querySelectorAll('.note-card').length, overflow:document.documentElement.scrollWidth>window.innerWidth, stacked:(() => { const a=document.querySelector('.poll-panel').getBoundingClientRect(); const b=document.querySelector('.summary-panel').getBoundingClientRect(); return b.top >= a.bottom - 1; })()})`)
    // 本机同时在跑别的测试时，PowerShell 读取当前窗口偶尔会变慢；给初始连接留出恢复时间。
    if (initial.connected.includes('已连接') && initial.note) break
  }
  if (!initial.connected.includes('已连接')) throw new Error('页面未显示已连接：' + initial.connected)
  if (!initial.note) throw new Error('页面没有渲染已有笔记')
  if (initial.overflow) throw new Error('桌面页面存在横向溢出')
  if (!initial.stacked) throw new Error('实时轮询和实时总结没有上下排列')
  const sectionMeta = await evaluate(`(() => { const a=document.querySelector('.section-download'); return { count:document.querySelectorAll('.section-download').length, href:a?.href || '' } })()`)
  if (sectionMeta.count < 2) throw new Error('不是每个知识主题都有单独下载入口')
  const sectionFile = await fetch(sectionMeta.href)
  if (!sectionFile.ok || !/wordprocessingml/.test(sectionFile.headers.get('content-type') || '')) throw new Error('单个知识点 Word 下载失败')
  await sectionFile.arrayBuffer()
  if (await evaluate(`document.querySelectorAll('.section-extension').length`) < 1) throw new Error('终版笔记没有显示与视频知识点结合的拓展')
  const noteWords = await evaluate(`document.querySelector('#notePreview').innerText`)
  if (/转写|字幕/.test(noteWords)) throw new Error('笔记正文里仍出现了机器转写/字幕字样')
  const extensionInfo = await evaluate(`(() => { const b=document.querySelector('.section-extension .extension-body'); return { body:b?.innerText || '', structured:Boolean(document.querySelector('.section-extension .extension-body .rich-heading, .section-extension .extension-body .extension-list, .section-extension .extension-body .rich-code')), legacy:Boolean(document.querySelector('.section-extension .extension-key')) } })()`)
  if (extensionInfo.body.trim().length < 40 || !extensionInfo.structured) throw new Error('拓展讲解没有渲染为自由组织的讲解正文')
  if (extensionInfo.legacy) throw new Error('这条笔记的拓展讲解仍在使用旧的固定栏目')
  // 只验证删除弹窗和取消，真实删除行为由隔离的运行时测试覆盖，绝不删用户的笔记。
  await evaluate(`document.querySelector('.note-delete').click()`)
  await sleep(150)
  const deleteDialog = await evaluate(`({ open:document.querySelector('#deleteDialog').open, title:document.querySelector('#deleteTitle').textContent })`)
  if (!deleteDialog.open || !deleteDialog.title.includes('删除')) throw new Error('删除按钮没有打开确认弹窗')
  await evaluate(`document.querySelector('#cancelDelete').click()`)
  await sleep(100)
  if (await evaluate(`document.querySelector('#deleteDialog').open`)) throw new Error('取消删除后弹窗没有关闭')
  // 回归：展开第二个主题后跨过至少一次 SSE 状态刷新，不能被重绘收起。
  const opened = await evaluate(`(() => { const d=document.querySelectorAll('#noteSections details')[1]; if(!d) return false; d.open=true; return d.open })()`)
  if (!opened) throw new Error('没有可展开的知识主题')
  await sleep(3300)
  const stayedOpen = await evaluate(`document.querySelectorAll('#noteSections details')[1].open`)
  if (!stayedOpen) throw new Error('实时状态刷新后展开了的知识主题又被收回')
  await evaluate(`document.querySelectorAll('#noteSections details')[1].open=false`)
  await sleep(3300)
  const stayedClosed = await evaluate(`!document.querySelectorAll('#noteSections details')[1].open`)
  if (!stayedClosed) throw new Error('用户主动收起的主题被状态刷新重新展开')
  const original = await (await fetch(base + '/api/state')).json()
  const originalInterval = Math.round(original.settings.pollIntervalMs / 1000)
  const originalEnabled = original.settings.enabled

  // 关闭再打开开关，验证状态改变和持久化 API。
  await evaluate(`document.querySelector('#enabledToggle').click()`)
  await sleep(500)
  let st = await (await fetch(base + '/api/state')).json()
  if (st.settings.enabled !== false) throw new Error('界面开关未能暂停自动识别')
  const badge = await evaluate(`document.querySelector('#pollBadgeText').textContent`)
  if (badge !== '已暂停') throw new Error('关闭后的轮询徽标不对：' + badge)
  await evaluate(`document.querySelector('#enabledToggle').click()`)
  await sleep(400)

  // 非法间隔应该在页面内被拦截，不发给后台。
  await evaluate(`(() => { const i=document.querySelector('#intervalInput'); i.value='1'; i.dispatchEvent(new Event('input',{bubbles:true})); document.querySelector('#intervalSave').click(); })()`)
  await sleep(150)
  const errorVisible = await evaluate(`!document.querySelector('#intervalError').hidden`)
  if (!errorVisible) throw new Error('非法轮询间隔没有在页面显示错误')
  // 修改为 7 秒，再恢复原值。
  await evaluate(`(() => { const i=document.querySelector('#intervalInput'); i.value='7'; i.dispatchEvent(new Event('input',{bubbles:true})); document.querySelector('#intervalSave').click(); })()`)
  st = await waitState((x) => x.settings.pollIntervalMs === 7000)
  if (st.settings.pollIntervalMs !== 7000) throw new Error('界面修改轮询间隔未生效')
  await evaluate(`(() => { const i=document.querySelector('#intervalInput'); i.value='${originalInterval}'; i.dispatchEvent(new Event('input',{bubbles:true})); document.querySelector('#intervalSave').click(); })()`)
  await waitState((x) => x.settings.pollIntervalMs === originalInterval * 1000)
  if (!originalEnabled) await evaluate(`document.querySelector('#enabledToggle').click()`)

  await evaluate(`document.querySelector('#pollNow').click()`)
  await sleep(1300)
  st = await (await fetch(base + '/api/state')).json()
  if (!st.observer.lastPollAt) throw new Error('立即轮询按钮没有触发轮询')
  await evaluate(`document.querySelector('#settingsButton').click()`)
  await sleep(200)
  const dialogOpen = await evaluate(`document.querySelector('#settingsDialog').open`)
  if (!dialogOpen) throw new Error('设置按钮没有打开设置对话框')
  const visionControl = await evaluate(`({ present: Boolean(document.querySelector('#visionToggle')), status: document.querySelector('#visionAvailability')?.textContent || '', label: document.querySelector('label[for="visionToggle"]')?.innerText || '' })`)
  if (!visionControl.present || !visionControl.status) throw new Error('设置对话框缺少视频画面理解开关')
  const verificationControl = await evaluate(`({ present: Boolean(document.querySelector('#verificationToggle')), status: document.querySelector('#verificationState')?.textContent || '', label: document.querySelector('label[for="verificationToggle"]')?.innerText || '' })`)
  if (!verificationControl.present || !verificationControl.status) throw new Error('设置对话框缺少证据核验开关')
  const vlmControl = await evaluate(`({ present: Boolean(document.querySelector('#vlmEnabled')), status: document.querySelector('#vlmState')?.textContent || '', baseUrl: document.querySelector('#vlmBaseUrl')?.value || '', model: document.querySelector('#vlmModel')?.value || '', timeout: document.querySelector('#vlmTimeoutMs')?.value || '', maxFrames: document.querySelector('#vlmMaxFrames')?.value || '' })`)
  if (!vlmControl.present || !vlmControl.status) throw new Error('设置对话框缺少本地 VLM 配置')
  await evaluate(`document.querySelector('#closeSettings').click()`)
  const coverageText = await evaluate(`document.querySelector('#noteCoverage')?.textContent || ''`)
  const verificationText = await evaluate(`document.querySelector('#noteVerification')?.innerText || ''`)
  const claimFlags = await evaluate(`document.querySelectorAll('.claim-flag').length`)

  // 知识库问答：面板始终存在；只有显式开启隔离冒烟时才提交问题（会调用模型）。
  const askPanel = await evaluate(`({ form: Boolean(document.querySelector('#askForm')), input: Boolean(document.querySelector('#askInput')), submit: Boolean(document.querySelector('#askSubmit')), thread: Boolean(document.querySelector('#askThread')) })`)
  if (!askPanel.form || !askPanel.input || !askPanel.submit || !askPanel.thread) throw new Error('知识库问答面板缺少必要控件')
  let askCheck = null
  if (process.env.COURSETRACE_SMOKE_ASK === '1') {
    await evaluate(`(() => { const i=document.querySelector('#askInput'); i.value='我之前在哪节课看过依赖数组？'; document.querySelector('#askForm').requestSubmit(); })()`)
    let askReady = null
    for (let i = 0; i < 80; i++) {
      await sleep(250)
      askReady = await evaluate(`(() => {
        const turn=document.querySelector('#askThread .ask-turn');
        const card=turn?.querySelector('.source-card');
        return {
          turns: document.querySelectorAll('#askThread .ask-turn').length,
          error: document.querySelector('#askError')?.hidden === false ? document.querySelector('#askError').textContent : '',
          answer: turn?.querySelector('.ask-answer')?.innerText || '',
          cites: turn?.querySelectorAll('.ask-cite').length || 0,
          cards: turn?.querySelectorAll('.source-card').length || 0,
          cardText: card?.innerText || '',
          cardVideoId: card?.dataset.videoId || '',
          cardSection: card?.dataset.sectionIndex || '',
          badge: document.querySelector('#askBadge')?.textContent || '',
        }
      })()`)
      if (askReady.cards > 0 || askReady.error) break
    }
    if (!askReady || askReady.cards < 1) throw new Error('知识库问答没有返回来源卡片：' + JSON.stringify({ askReady, askPanel }))
    if (!askReady.answer || !askReady.cites) throw new Error('知识库问答回答缺少引用标记：' + JSON.stringify(askReady))
    if (!/依赖数组/.test(askReady.cardText) || !/证据已核验|部分支持|尚未核验|证据不足/.test(askReady.cardText)) throw new Error('来源卡片缺少课程信息或核验状态：' + askReady.cardText)
    await evaluate(`document.querySelector('#askThread .ask-turn .source-open').click()`)
    let jumped = null
    for (let i = 0; i < 40; i++) {
      await sleep(200)
      jumped = await evaluate(`({ visible: !document.querySelector('#notePreview').hidden, title: document.querySelector('#noteTitle')?.textContent || '', focused: Boolean(document.querySelector('#noteSections details.is-source-focus')), openCount: document.querySelectorAll('#noteSections details[open]').length, summaryTitle: document.querySelector('#summaryTitle')?.textContent || '', panelGap: (() => { const a=document.querySelector('.ask-panel').getBoundingClientRect(); const b=document.querySelector('#notePreview').getBoundingClientRect(); return b.bottom <= a.top + 1 || b.top >= a.bottom - 1 })() })`)
      if (jumped.visible && /React/.test(jumped.title) && (askReady.cardSection === '' || jumped.openCount > 0)) break
    }
    if (!jumped.visible || !/React/.test(jumped.title)) throw new Error('点击来源卡片没有打开对应笔记：' + JSON.stringify(jumped))
    if (askReady.cardSection !== '' && !jumped.focused) throw new Error('点击来源卡片没有定位到对应知识点：' + JSON.stringify({ askReady, jumped }))
    if (jumped.summaryTitle !== '知识总结') throw new Error('来源跳转干扰了实时总结面板：' + jumped.summaryTitle)
    askCheck = { ...askReady, jumped }
    await evaluate(`(() => { document.querySelector('#askClear')?.click(); })()`)
  }

  // 知识图谱：面板必须存在；只有显式开启隔离冒烟时才触发构建（会调用模型）。
  const graphPanel = await evaluate(`({ build: Boolean(document.querySelector('#graphBuild')), input: Boolean(document.querySelector('#graphSearchInput')), visual: Boolean(document.querySelector('#graphVisual')), detail: Boolean(document.querySelector('#graphDetail')) })`)
  if (!graphPanel.build || !graphPanel.input || !graphPanel.visual || !graphPanel.detail) throw new Error('知识图谱面板缺少必要控件')
  let graphCheck = null
  if (process.env.COURSETRACE_SMOKE_GRAPH === '1') {
    await evaluate(`document.querySelector('#graphBuild').click()`)
    let graphDirectory = null
    for (let i = 0; i < 80; i++) {
      await sleep(250)
      graphDirectory = await evaluate(`(() => {
        const badge = document.querySelector('#graphBadge')?.textContent || ''
        const err = document.querySelector('#graphError')?.hidden === false ? document.querySelector('#graphError').textContent : ''
        return {
          badge, err,
          tabs: document.querySelectorAll('#graphSubjectTabs .graph-subject-tab').length,
          cards: document.querySelectorAll('#graphSubjectOverview .graph-subject-card').length,
          overviewVisible: !document.querySelector('#graphSubjectOverview').hidden,
          graphHidden: document.querySelector('#graphContent').hidden,
          nodes: document.querySelectorAll('#graphVisual .graph-node').length,
        }
      })()`)
      if ((graphDirectory.cards >= 1 && graphDirectory.tabs >= 2) || graphDirectory.err) break
    }
    if (!graphDirectory || graphDirectory.cards < 1 || graphDirectory.tabs < 2) throw new Error('知识图谱没有按学科分类展示入口：' + JSON.stringify(graphDirectory))
    if (!graphDirectory.overviewVisible || !graphDirectory.graphHidden) throw new Error('图谱默认应显示学科分类而不是混在一起的全库网图：' + JSON.stringify(graphDirectory))
    await evaluate(`document.querySelector('#graphSubjectOverview .graph-subject-card').click()`)
    let built = null
    for (let i = 0; i < 60; i++) {
      await sleep(150)
      built = await evaluate(`(() => {
        const badge = document.querySelector('#graphBadge')?.textContent || ''
        const err = document.querySelector('#graphError')?.hidden === false ? document.querySelector('#graphError').textContent : ''
        return { badge, err, nodes: document.querySelectorAll('#graphVisual .graph-node').length, edges: document.querySelectorAll('#graphVisual .graph-edge').length, inferred: document.querySelectorAll('#graphVisual .graph-edge.is-inferred').length, explicit: document.querySelectorAll('#graphVisual .graph-edge.is-explicit').length, list: document.querySelectorAll('#graphList .graph-list-item').length, note: document.querySelector('#graphVisual .graph-visual-note')?.textContent || '', activeTab: document.querySelector('#graphSubjectTabs .graph-subject-tab.is-active')?.textContent || '' }
      })()`)
      if (built.nodes >= 2 || built.err) break
    }
    if (!built || built.nodes < 2) throw new Error('知识图谱学科视图没有渲染概念：' + JSON.stringify(built))
    if (!built.inferred || !built.explicit) throw new Error('图谱视图没有区分明确关系与 AI 推断：' + JSON.stringify(built))
    await evaluate(`(() => { const i=document.querySelector('#graphSearchInput'); i.value='依赖数组'; document.querySelector('#graphSearchForm').requestSubmit(); })()`)
    let searched = null
    for (let i = 0; i < 40; i++) {
      await sleep(150)
      searched = await evaluate(`({ count: document.querySelectorAll('#graphList .graph-list-item').length, text: document.querySelector('#graphList')?.innerText || '' })`)
      if (searched.count >= 1 && /依赖/.test(searched.text)) break
    }
    if (!searched || searched.count < 1) throw new Error('图谱概念搜索没有结果：' + JSON.stringify(searched))
    await evaluate(`document.querySelector('#graphList .graph-list-item').click()`)
    let detail = null
    for (let i = 0; i < 40; i++) {
      await sleep(150)
      detail = await evaluate(`(() => {
        const box = document.querySelector('#graphDetail')
        return { text: box?.innerText || '', edgeCards: box?.querySelectorAll('.graph-edge-card').length || 0, sourceCards: box?.querySelectorAll('.graph-source-card').length || 0, explicit: box?.querySelectorAll('.graph-origin.is-explicit').length || 0, inferred: box?.querySelectorAll('.graph-origin.is-inferred').length || 0 }
      })()`)
      if (detail.edgeCards >= 1 && detail.sourceCards >= 1) break
    }
    if (!detail || detail.edgeCards < 1 || detail.sourceCards < 1) throw new Error('图谱概念详情缺少关系或来源：' + JSON.stringify(detail))
    if (!detail.explicit || !detail.inferred) throw new Error('概念详情没有区分笔记明确与 AI 推断：' + JSON.stringify(detail))
    if (!/笔记明确提到/.test(detail.text) || !/AI 推断/.test(detail.text)) throw new Error('概念详情缺少来源性质文案：' + detail.text.slice(0, 300))
    const cardsBeforeIgnore = detail.edgeCards
    await evaluate(`document.querySelector('#graphDetail .graph-edge-card .is-ignore').click()`)
    let afterIgnore = null
    for (let i = 0; i < 40; i++) {
      await sleep(200)
      afterIgnore = await evaluate(`({ edgeCards: document.querySelectorAll('#graphDetail .graph-edge-card').length, text: document.querySelector('#graphDetail')?.innerText || '' })`)
      if (afterIgnore.edgeCards < cardsBeforeIgnore) break
    }
    if (!afterIgnore || afterIgnore.edgeCards >= cardsBeforeIgnore) throw new Error('忽略图谱关系后详情没有更新：' + JSON.stringify({ cardsBeforeIgnore, afterIgnore }))
    await evaluate(`document.querySelector('#graphDetail .graph-source-card .graph-mini-button').click()`)
    let jumped = null
    for (let i = 0; i < 40; i++) {
      await sleep(200)
      jumped = await evaluate(`({ visible: !document.querySelector('#notePreview').hidden, title: document.querySelector('#noteTitle')?.textContent || '', focused: Boolean(document.querySelector('#noteSections details.is-source-focus')), summaryTitle: document.querySelector('#summaryTitle')?.textContent || '' })`)
      if (jumped.visible && /React/.test(jumped.title)) break
    }
    if (!jumped || !jumped.visible || !/React/.test(jumped.title)) throw new Error('图谱来源没有打开对应笔记：' + JSON.stringify(jumped))
    if (jumped.summaryTitle !== '知识总结') throw new Error('图谱跳转干扰了实时总结面板：' + jumped.summaryTitle)
    graphCheck = { directory: graphDirectory, built, searched: { count: searched.count }, detail: { edgeCards: detail.edgeCards, sourceCards: detail.sourceCards, explicit: detail.explicit, inferred: detail.inferred }, afterIgnore: { edgeCards: afterIgnore.edgeCards }, jumped }
  }

  // 复习计划：面板必须存在；只有显式开启隔离冒烟时才生成卡片并完整走一遍“问题→显示答案→评分”。
  const studyPanel = await evaluate(`({ generate: Boolean(document.querySelector('#studyGenerate')), start: Boolean(document.querySelector('#studyStart')), session: Boolean(document.querySelector('#studySession')), reveal: Boolean(document.querySelector('#studyReveal')), answer: Boolean(document.querySelector('#studyAnswerBox')), ratings: document.querySelectorAll('.study-rate').length })`)
  if (!studyPanel.generate || !studyPanel.start || !studyPanel.reveal || !studyPanel.answer) throw new Error('复习计划面板缺少必要控件')
  if (studyPanel.ratings !== 4) throw new Error('复习面板必须有四档评分按钮')
  let studyCheck = null
  if (process.env.COURSETRACE_SMOKE_STUDY === '1') {
    await evaluate(`document.querySelector('#studyGenerate').click()`)
    let status = null
    for (let i = 0; i < 40; i++) {
      await sleep(200)
      status = await (await fetch(base + '/api/study/status')).json()
      if (status.study?.totalCards >= 1) break
    }
    if (!status?.study || status.study.totalCards < 1) throw new Error('从笔记生成复习卡片失败：' + JSON.stringify(status))
    for (let i = 0; i < 30; i++) {
      await sleep(150)
      const ready = await evaluate(`({ emptyHidden: document.querySelector('#studyEmpty').hidden, newCount: document.querySelector('#studyNewCount').textContent, badge: document.querySelector('#studyBadge').textContent })`)
      if (ready.emptyHidden && (Number(ready.newCount) > 0 || /待复习/.test(ready.badge))) break
    }
    await evaluate(`document.querySelector('#studyStart').click()`)
    let shown = null
    for (let i = 0; i < 40; i++) {
      await sleep(150)
      shown = await evaluate(`({ sessionVisible: !document.querySelector('#studySession').hidden, question: document.querySelector('#studyQuestion').textContent, answerHidden: document.querySelector('#studyAnswerBox').hidden, revealVisible: !document.querySelector('#studyReveal').hidden })`)
      if (shown.sessionVisible && shown.question && shown.answerHidden) break
    }
    if (!shown.sessionVisible || !shown.question || !shown.answerHidden) throw new Error('复习会话没有先只显示问题：' + JSON.stringify(shown))
    const beforeReveal = await (await fetch(base + '/api/study/status')).json()
    await evaluate(`document.querySelector('#studyReveal').click()`)
    let revealed = null
    for (let i = 0; i < 30; i++) {
      await sleep(150)
      revealed = await evaluate(`({ answerHidden: document.querySelector('#studyAnswerBox').hidden, answer: document.querySelector('#studyAnswer').textContent, meta: document.querySelector('#studyAnswerMeta').innerText || '', ratingsDisabled: [...document.querySelectorAll('.study-rate')].some((b) => b.disabled) })`)
      if (!revealed.answerHidden && revealed.answer) break
    }
    if (revealed.answerHidden || !revealed.answer) throw new Error('点击显示答案后没有显示答案：' + JSON.stringify(revealed))
    if (revealed.ratingsDisabled) throw new Error('显示答案后评分按钮不可用')
    const afterReveal = await (await fetch(base + '/api/study/status')).json()
    if (afterReveal.study.totalReviews !== beforeReveal.study.totalReviews) throw new Error('只显示答案不应记录复习')
    await evaluate(`document.querySelector('#studyOpenNote').click()`)
    let noteJump = null
    for (let i = 0; i < 40; i++) {
      await sleep(150)
      noteJump = await evaluate(`({ visible: !document.querySelector('#notePreview').hidden, title: document.querySelector('#noteTitle')?.textContent || '' })`)
      if (noteJump.visible && /React/.test(noteJump.title)) break
    }
    if (!noteJump.visible || !/React/.test(noteJump.title)) throw new Error('复习卡片打开原笔记失败：' + JSON.stringify(noteJump))
    await evaluate(`document.querySelector('.study-rate[data-rating="3"]').click()`)
    let reviewed = null
    for (let i = 0; i < 40; i++) {
      await sleep(200)
      reviewed = await (await fetch(base + '/api/study/status')).json()
      if (reviewed.study?.totalReviews > beforeReveal.study.totalReviews) break
    }
    if (!reviewed?.study || reviewed.study.totalReviews <= beforeReveal.study.totalReviews) throw new Error('提交评分后没有保存复习记录：' + JSON.stringify(reviewed))
    const summary = await evaluate(`({ hidden: document.querySelector('#studySummary').hidden, text: document.querySelector('#studySummary').innerText || '', done: document.querySelector('#studyDoneToday').textContent })`)
    if (summary.text && summary.hidden) throw new Error('复习完成后摘要未显示')
    studyCheck = { totalCards: status.study.totalCards, shown, revealed: { hasAnswer: true, meta: revealed.meta.slice(0, 120) }, noteJump, reviewed: { totalReviews: reviewed.study.totalReviews, todayReviewed: reviewed.study.todayReviewed }, summary: summary.text.slice(0, 160) }
  }

  // 流式音频识别增量草稿：转写进行中页面必须先显示随堂草稿，完成后才显示终版。
  let streamCheck = null
  if (process.env.COURSETRACE_SMOKE_STREAM === '1') {
    const gate1 = process.env.COURSETRACE_SMOKE_GATE1
    const gate2 = process.env.COURSETRACE_SMOKE_GATE2
    if (!gate1 || !gate2) throw new Error('流式冒烟缺少 gate 文件路径')
    const scanRes = await fetch(base + '/api/scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CourseTrace': '1' },
      body: JSON.stringify({ url: 'https://www.bilibili.com/video/BVSTREAM/?p=1' }),
    })
    const scanData = await scanRes.json()
    if (!scanRes.ok || scanData.status !== 'queued') throw new Error('流式冒烟课程入队失败：' + JSON.stringify(scanData))
    let live1 = null
    for (let i = 0; i < 100; i++) {
      await sleep(200)
      live1 = await evaluate(`(() => {
        const box = document.querySelector('#liveNotes')
        const parts = [...document.querySelectorAll('#liveParts .live-part')].map((p) => ({
          text: p.querySelector('.live-text')?.textContent || '',
          status: p.querySelector('.live-part-status')?.textContent || '',
        }))
        return {
          visible: Boolean(box && !box.hidden),
          status: document.querySelector('#liveStatusText')?.textContent || '',
          message: document.querySelector('#liveMessage')?.textContent || '',
          parts,
          progressVisible: !document.querySelector('#summaryProgress').hidden,
          noteVisible: !document.querySelector('#notePreview').hidden,
          badge: document.querySelector('#summaryBadge')?.textContent || '',
        }
      })()`)
      if (live1.visible && live1.parts.length >= 1 && live1.parts.some((p) => p.text.trim())) break
    }
    if (!live1?.visible || !live1.parts.length || !live1.parts.some((p) => p.text.trim())) throw new Error('转写进行中页面没有显示增量草稿：' + JSON.stringify(live1))
    if (!live1.progressVisible || live1.noteVisible) throw new Error('转写进行中不应显示终版笔记：' + JSON.stringify(live1))
    const liveWords = [live1.status, live1.message, ...live1.parts.map((p) => p.text)].join(' ')
    if (/转写|字幕/.test(liveWords)) throw new Error('实时草稿区域出现禁用词：' + JSON.stringify({ status: live1.status, message: live1.message }))
    writeFileSync(gate1, 'go', 'utf8')
    let live2 = null
    for (let i = 0; i < 100; i++) {
      await sleep(150)
      live2 = await evaluate(`(() => ({
        visible: !document.querySelector('#liveNotes').hidden,
        count: document.querySelectorAll('#liveParts .live-part').length,
        texts: [...document.querySelectorAll('#liveParts .live-text')].map((n) => n.textContent || ''),
        message: document.querySelector('#liveMessage')?.textContent || '',
      }))()`)
      if (live2.visible && live2.count >= 2 && live2.texts[1].trim()) break
    }
    if (!live2?.visible || live2.count < 2 || !live2.texts[1].trim()) throw new Error('后续增量草稿没有通过 SSE 追加到页面：' + JSON.stringify(live2))
    const beforeFinal = await evaluate(`({ progressVisible: !document.querySelector('#summaryProgress').hidden, noteVisible: !document.querySelector('#notePreview').hidden })`)
    if (!beforeFinal.progressVisible || beforeFinal.noteVisible) throw new Error('转写未结束时不应出现终版笔记：' + JSON.stringify(beforeFinal))
    writeFileSync(gate2, 'go', 'utf8')
    let finalView = null
    for (let i = 0; i < 140; i++) {
      await sleep(200)
      finalView = await evaluate(`(() => ({
        noteVisible: !document.querySelector('#notePreview').hidden,
        title: document.querySelector('#noteTitle')?.textContent || '',
        progressHidden: document.querySelector('#summaryProgress').hidden,
        liveVisible: Boolean(document.querySelector('#liveNotes') && !document.querySelector('#liveNotes').hidden && !document.querySelector('#summaryProgress').hidden),
        badge: document.querySelector('#summaryBadge')?.textContent || '',
        previewText: document.querySelector('#notePreview')?.innerText || '',
      }))()`)
      if (finalView.noteVisible && /流式课堂/.test(finalView.title) && finalView.progressHidden) break
    }
    if (!finalView?.noteVisible || !/流式课堂/.test(finalView.title)) throw new Error('流式课程没有进入终版显示：' + JSON.stringify(finalView))
    if (finalView.liveVisible || !/终版/.test(finalView.badge)) throw new Error('终版完成后草稿区域没有收起或未标记终版：' + JSON.stringify(finalView))
    if (/转写|字幕/.test(finalView.previewText)) throw new Error('终版页面出现机器转写/字幕字样')
    streamCheck = {
      scanStatus: scanData.status,
      live1: { status: live1.status, message: live1.message, parts: live1.parts.map((p) => ({ text: p.text.slice(0, 80), status: p.status })) },
      live2: { count: live2.count, texts: live2.texts.map((t) => t.slice(0, 80)) },
      final: { title: finalView.title, badge: finalView.badge, progressHidden: finalView.progressHidden, liveVisible: finalView.liveVisible },
    }
  }

  const shot = await send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(join(shotDir, 'ui-live.png'), Buffer.from(shot.data, 'base64'))
  await evaluate(`document.querySelector('.library-panel').scrollIntoView({ block: 'start' })`)
  await sleep(250)
  const libraryShot = await send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(join(shotDir, 'ui-library.png'), Buffer.from(libraryShot.data, 'base64'))
  // 故障注入：让 SSE 永远连不上，但普通 HTTP 仍可用。页面必须自己补拉状态，
  // 不能停在“0 秒/上次 10:46:12”。这是“连接没断但永远没有新状态”的回归测试。
  await send('Network.enable')
  await send('Network.setBlockedURLs', { urls: ['*api/events*'] })
  await send('Page.reload')
  let fallbackStart
  for (let i = 0; i < 40; i++) {
    await sleep(300)
    fallbackStart = await evaluate(`({ requests:performance.getEntriesByType('resource').filter((e)=>e.name.includes('/api/state')).length, countdown:document.querySelector('#countdown').textContent, lastPoll:document.querySelector('#lastPollText').textContent, connection:document.querySelector('#connectionLabel').textContent })`)
    if (fallbackStart.connection.includes('已连接') || fallbackStart.connection.includes('同步')) break
  }
  if (!fallbackStart.connection.includes('已连接') && !fallbackStart.connection.includes('同步')) throw new Error('SSE 不可用但 HTTP 可用时，页面没有正常显示连接状态：' + JSON.stringify({ fallbackStart, exceptions: exceptions.slice(-3) }))
  let fallbackNow = fallbackStart
  let fallbackRecovered = false
  for (let i = 0; i < 36; i++) {
    await sleep(500)
    fallbackNow = await evaluate(`({ requests:performance.getEntriesByType('resource').filter((e)=>e.name.includes('/api/state')).length, countdown:document.querySelector('#countdown').textContent, lastPoll:document.querySelector('#lastPollText').textContent, connection:document.querySelector('#connectionLabel').textContent })`)
    if (fallbackNow.requests > fallbackStart.requests + 1 && fallbackNow.countdown !== '0 秒' && fallbackNow.countdown !== '同步中…') {
      fallbackRecovered = true
      break
    }
  }
  if (!fallbackRecovered) throw new Error('SSE 静默失效时页面卡住了：' + JSON.stringify({ fallbackStart, fallbackNow }))
  if (fallbackNow.requests > 25) throw new Error('SSE 不可用时页面补拉过于频繁，可能形成请求风暴：' + fallbackNow.requests)
  if (exceptions.some((item) => /CourseTrace 状态渲染失败/.test(item))) throw new Error('强制回退刷新时出现页面脚本异常')
  if (exceptions.length) throw new Error('页面有脚本异常：' + exceptions.join('; '))
  console.log(JSON.stringify({ ok: true, ...initial, visionControl, verificationControl, vlmControl, coverageText, verificationText, claimFlags, askPanel, askCheck, graphPanel, graphCheck, studyPanel, studyCheck, streamCheck, sectionOpenPersists: true, intervalChange: true, switch: true, manualPoll: true, settingsDialog: true, silentSseRecovery: fallbackNow }, null, 2))
} finally {
  try { ws?.close() } catch { /* ignore */ }
  try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }) } catch { /* ignore */ }
  await sleep(300)
  try { rmSync(profile, { recursive: true, force: true }) } catch { /* ignore */ }
}
