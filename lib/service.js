import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { buildEvidence, coverageReport } from './evidence.js'
import { ClaimVerifier, buildFailedVerification, createSkippedVerification } from './verifier.js'
import { IncrementalDraftSession } from './incremental.js'
import { buildOverviewView, buildHandbookView, buildVideoView, renderDocx } from './document.js'
import { cleanTitle, ensureDir, errorText, fileStamp, hms, normTitle, now, parseBvUrl, safeName, sha1, titleSimilarity } from './util.js'

export class PermanentError extends Error {
  constructor(message) {
    super(message)
    this.name = 'PermanentError'
    this.permanent = true
  }
}

function normalizeSubjectName(value) {
  return String(value || '').trim().replace(/[\s·・\-—_:：/\\]+/g, '').toLowerCase()
}

export class CourseTraceService {
  constructor({ store, config, bili, analyzer, deliver = null, scriptPath = null, python = null, transcriber = null, frameCapture = null, visionEnabled = true, verifier = null, verificationEnabled = true, getVlmConfig = null, onVlmResult = null, log = () => {}, onProgress = () => {}, onLive = () => {} }) {
    this.store = store
    this.config = config
    this.bili = bili
    this.analyzer = analyzer
    this.deliver = deliver
    this.scriptPath = scriptPath
    this.python = python
    this.transcriber = transcriber
    this.frameCapture = frameCapture
    this.visionEnabled = visionEnabled !== false
    this.visionMode = config.vision || 'auto'
    this.incrementalMode = config.incrementalDraft || 'auto'
    this.incrementalSession = null
    this._incrementalDraftText = ''
    this._asrLiveVideoId = null
    this._asrProgressAt = 0
    this.verifier = verifier
    this.verificationEnabled = verificationEnabled !== false
    this.verificationMode = config.verification || 'auto'
    this._autoVerifier = null
    this.getVlmConfig = getVlmConfig
    this.onVlmResult = onVlmResult
    this.log = log
    this.onProgress = onProgress
    this.onLive = onLive
    this.liveDraft = null
    this.timer = null
    this.workerTimer = null
    this.busy = false
    this.activeVideoId = null
    this.lastObservation = null
    this.inflightSignals = new Set()
    this._recover()
    ensureDir(this.config.libraryDir)
    ensureDir(this.config.dataDir)
    ensureDir(join(this.config.dataDir, 'snapshots'))
  }

  _recover() {
    const t = Date.now()
    this.store.db.prepare("UPDATE jobs SET state='retry', next_at=?, updated_at=? WHERE state='processing'").run(t, t)
  }

  _progress(videoId, stage, message, extra = {}) {
    try { this.onProgress({ videoId, stage, message, ...extra, at: now() }) } catch { /* UI progress never breaks the job */ }
  }

  /** 建立一次流式实时草稿；它只存在于本次整理期间，不冒充已校验的终版笔记。 */
  beginLiveDraft({ videoId, title, subject = '', status = 'preparing', message = null }) {
    // 同一进程里 revision 必须跨草稿会话保持单调，否则页面会把新一轮流式输出
    // 当成“比上一轮终版更旧的快照”而丢弃（尤其是对同一视频重新整理时）。
    const revision = this.liveDraft?.revision || 0
    this.liveDraft = {
      videoId, title, subject, revision, status,
      message: message || (status === 'listening' ? '正在随讲解整理草稿…' : '正在准备实时笔记'),
      startedAt: now(), updatedAt: now(),
      totalParts: 0, parts: [], finalAt: null, error: null,
      asrSegments: 0, asrTimeMs: 0, asrChars: 0,
    }
    this._emitLive()
  }

  /** 音频识别开始时尽早建立（或复用）实时草稿区，不等识别结束才出现。 */
  _prepareAsrLiveDraft(video) {
    const existing = this.liveDraft
    const reusable = existing && existing.videoId === video.id
      && !['revised', 'failed'].includes(existing.status) && !existing.finalAt
    if (!reusable) {
      this.beginLiveDraft({
        videoId: video.id, title: video.title, subject: '', status: 'listening',
        message: '正在随讲解整理草稿，边听边记',
      })
    } else {
      existing.status = 'listening'
      existing.message = '正在随讲解整理草稿，边听边记'
      existing.asrSegments = 0
      existing.asrTimeMs = 0
      existing.asrChars = 0
      this._emitLive()
    }
    this._asrLiveVideoId = video.id
    this._asrProgressAt = 0
  }

  _emitLive() {
    if (!this.liveDraft) return
    this.liveDraft.revision += 1
    this.liveDraft.updatedAt = now()
    try { this.onLive(this.liveDraft) } catch { /* 页面展示失败不能中断整理 */ }
  }

  applyLiveEvent(event = {}) {
    const live = this.liveDraft
    if (!live || (event.videoId && event.videoId !== live.videoId)) return
    const index = Number.isFinite(Number(event.index)) ? Number(event.index) : -1
    let part = index >= 0 ? live.parts.find((p) => p.index === index) : null
    if (event.type === 'part-start') {
      live.totalParts = Number(event.total) || live.totalParts || Math.max(live.parts.length + 1, index + 1)
      if (!part) {
        const startMs = Number.isFinite(event.startMs) ? event.startMs : 0
        const endMs = Number.isFinite(event.endMs) ? event.endMs : startMs
        part = {
          index, startMs, endMs,
          label: event.label || (endMs > startMs ? `${hms(startMs)}–${hms(endMs)}` : '视频简介'),
          text: '', status: 'streaming', error: null,
          source: event.source || 'analysis',
          segments: Number(event.segments) || 0,
        }
        live.parts.push(part)
        live.parts.sort((a, b) => a.index - b.index)
        live.totalParts = Math.max(live.totalParts, live.parts.length)
      } else {
        part.status = 'streaming'
        if (event.label) part.label = event.label
      }
      if (Number.isFinite(event.asrSegments)) live.asrSegments = Math.max(Number(live.asrSegments) || 0, Number(event.asrSegments))
      if (Number.isFinite(event.asrTimeMs)) live.asrTimeMs = Math.max(Number(live.asrTimeMs) || 0, Number(event.asrTimeMs))
      if (Number.isFinite(event.asrChars)) live.asrChars = Math.max(Number(live.asrChars) || 0, Number(event.asrChars))
      live.status = 'streaming'
      live.message = event.message || `正在实时整理第 ${index + 1} / ${live.totalParts} 段讲解`
    } else if (event.type === 'delta') {
      if (!part) return
      part.text += String(event.delta || '')
      part.status = 'streaming'
      if (live.status !== 'streaming') live.status = 'streaming'
    } else if (event.type === 'part-text') {
      if (!part) return
      part.text = String(event.text || '')
    } else if (event.type === 'part-done') {
      if (!part) return
      part.status = 'draft'
      if (part.source === 'incremental') {
        live.message = `已整理到 ${part.label || '最新讲解'}，草稿随讲解继续更新`
      }
    } else if (event.type === 'part-error') {
      if (!part) return
      part.status = 'error'
      part.error = String(event.message || '这一段实时草稿未完成')
      if (part.source === 'incremental') live.message = '有一段随堂草稿未完成，继续跟随后续讲解整理'
    } else if (event.type === 'asr-progress') {
      live.asrSegments = Math.max(Number(live.asrSegments) || 0, Number(event.segments) || 0)
      live.asrTimeMs = Math.max(Number(live.asrTimeMs) || 0, Number(event.timeMs) || 0)
      live.asrChars = Math.max(Number(live.asrChars) || 0, Number(event.chars) || 0)
      if (!['finalizing', 'revised', 'failed'].includes(live.status)) {
        if (live.status !== 'streaming') live.status = 'listening'
        live.message = `正在随讲解整理 · 已听到 ${hms(live.asrTimeMs)} · 累计 ${live.asrSegments} 段`
      }
    } else if (event.type === 'finalizing') {
      live.status = 'finalizing'
      live.message = event.message || '正在对照完整讲解修订终版'
    } else if (event.type === 'revised') {
      live.status = 'revised'
      live.message = '终版已依据完整讲解修订'
      live.finalAt = now()
      live.error = null
    } else {
      return
    }
    this._emitLive()
  }

  failLiveDraft(videoId, message) {
    if (!this.liveDraft || this.liveDraft.videoId !== videoId) return
    this.liveDraft.status = 'failed'
    this.liveDraft.message = '实时笔记没有完成'
    this.liveDraft.error = String(message || '整理中断').slice(0, 500)
    this._emitLive()
  }

  start() {
    if (this.workerTimer) return
    this.workerTimer = setInterval(() => { this.tick().catch((e) => this.log(`worker tick error: ${errorText(e)}`)) }, 1000)
    if (typeof this.workerTimer.unref === 'function') this.workerTimer.unref()
    this.tick().catch((e) => this.log(`initial tick error: ${errorText(e)}`))
  }

  stop() {
    if (this.workerTimer) clearInterval(this.workerTimer)
    this.workerTimer = null
  }

  setObservation(info) {
    this.lastObservation = { ...info, at: now() }
  }

  _signalKey(signal) {
    const parsed = signal.url ? parseBvUrl(signal.url) : null
    const bvid = parsed?.id || signal.bvid || null
    const page = parsed?.page || signal.page || 1
    if (bvid) return { key: `bv:${bvid}:${page}`, bvid, page }
    if (!signal.title || !normTitle(signal.title)) throw new PermanentError('信号既没有 B 站视频地址，也没有可识别的标题')
    return { key: `title:${normTitle(signal.title)}`, bvid: null, page }
  }

  async acceptSignal(signal) {
    let identity
    try { identity = this._signalKey(signal) } catch (error) { return { status: 'ignored', reason: errorText(error) } }
    if (this.inflightSignals.has(identity.key)) return { status: 'duplicate', key: identity.key }
    const priorSignal = this.store.getSignal(identity.key)
    if (priorSignal) {
      // 用户手动删除后的记录保持静默，不会因为视频仍在播放就自动重生；
      // 只有显式的手动扫描才允许重新整理同一视频。
      if (priorSignal.status === 'deleted' && signal.source === 'manual') this.store.deleteSignal(identity.key)
      // “未能唯一确认”是暂态结果，不能把同一个视频永久当成已处理。冷却后重新尝试解析。
      else if (priorSignal.status === 'unresolved' && now() - priorSignal.updatedAt >= 120000) this.store.deleteSignal(identity.key)
      else return { status: 'duplicate', key: identity.key }
    }
    this.inflightSignals.add(identity.key)
    this.store.insertSignal({ key: identity.key, status: 'resolving' })
    try {
      let { bvid, page } = identity
      if (!bvid) {
        const found = await this.bili.search(signal.title)
        if (!found?.found) {
          this.store.updateSignal(identity.key, { status: 'unresolved' })
          return { status: 'ignored', reason: found?.reason || '标题无法唯一对应到视频' }
        }
        bvid = found.bvid
        page = Number(signal.page) || 1
      }
      if (!/^BV[0-9A-Za-z]+$/.test(bvid) && !/^av\d+$/i.test(bvid)) throw new PermanentError(`无效的视频标识：${bvid}`)
      const view = await this.bili.view(bvid)
      if (signal.source === 'bilibili-client-video' && titleSimilarity(cleanTitle(view.title), cleanTitle(signal.title)) < 0.55) {
        this.store.updateSignal(identity.key, { status: 'unresolved' })
        this.log(`client log video mismatch ${bvid}`)
        return { status: 'ignored', reason: '窗口标题和客户端刚才打开的播放记录不一致，暂不猜测整理' }
      }
      const picked = this.bili.pickPage(view, page)
      const videoId = `${view.bvid}:${picked.cid}`
      const existing = this.store.getVideo(videoId)
      if (existing) {
        this.store.updateSignal(identity.key, { videoId, status: 'duplicate' })
        return { status: 'duplicate', videoId, key: identity.key, page: picked.page, part: picked.part || '' }
      }
      const title = cleanTitle(view.title || signal.title)
      if (!title) throw new PermanentError('视频没有可用标题')
      const createdAt = now()
      this.store.transaction(() => {
        this.store.insertVideo({
          id: videoId, bvid: view.bvid, cid: picked.cid, page: picked.page, part: picked.part,
          url: `https://www.bilibili.com/video/${view.bvid}/?p=${picked.page}`,
          title, author: view.owner, durationMs: (picked.durationSec || view.durationSec || 0) * 1000,
          status: 'queued', metadata: { aid: view.aid, stat: view.stat, pubdate: view.pubdate, tname: view.tname },
          createdAt,
        })
        this.store.insertJob(videoId, { nextAt: createdAt, createdAt })
        this.store.updateSignal(identity.key, { videoId, status: 'queued' })
      })
      this.log(`queued ${videoId} ${title}`)
      return { status: 'queued', videoId, key: identity.key, page: picked.page, part: picked.part || '' }
    } catch (error) {
      // 暂时性的标题反查/视频信息失败不消耗“已看过”的去重记录。
      this.store.deleteSignal(identity.key)
      this.log(`signal failed ${identity.key}: ${errorText(error)}`)
      return { status: 'failed', reason: errorText(error), key: identity.key }
    } finally {
      this.inflightSignals.delete(identity.key)
    }
  }

  _subjectByName(value) {
    const target = normalizeSubjectName(value)
    if (!target) return null
    return this.store.listSubjects().find((s) => normalizeSubjectName(s.name) === target || s.aliases.some((a) => normalizeSubjectName(a) === target)) || null
  }

  _chooseSubject(classification) {
    const subjects = this.store.listSubjects()
    if (classification.subjectMode === 'existing') {
      const found = subjects.find((s) => s.id === classification.subjectId)
      if (found) return { existing: found, name: found.name, isNew: false }
      const byName = this._subjectByName(classification.subjectId) || this._subjectByName(classification.newSubjectName)
      if (byName) return { existing: byName, name: byName.name, isNew: false }
      throw new PermanentError('学科分类返回了不存在的已有学科，不能把它当作新学科自动创建')
    }
    if (classification.subjectMode === 'new') {
      const proposed = String(classification.newSubjectName || '').trim()
      if (!proposed) throw new PermanentError('分类结果声称是新学科，但没有给出学科名')
      const existing = this._subjectByName(proposed)
      if (existing) return { existing, name: existing.name, isNew: false }
      return { existing: null, name: proposed.slice(0, 20), isNew: true }
    }
    throw new PermanentError('未能把课程归入已有学科，也没有可用的新学科名称')
  }

  _ensureSubject(choice, keywords) {
    const t = now()
    if (choice.existing) {
      const old = this.store.getSubject(choice.existing.id)
      const merged = [...new Set([...(old.keywords || []), ...(keywords || [])])].slice(0, 40)
      if (merged.length !== old.keywords.length) this.store.updateSubject(old.id, { keywords: merged, updatedAt: t })
      return this.store.getSubject(old.id)
    }
    const existing = this._subjectByName(choice.name)
    if (existing) return existing
    const id = `sub_${sha1(normalizeSubjectName(choice.name)).slice(0, 14)}`
    return this.store.insertSubject({ id, name: choice.name, aliases: [], keywords: [...new Set(keywords || [])].slice(0, 30), createdAt: t, updatedAt: t })
  }

  _paths(video, subject) {
    const root = this.config.libraryDir
    const subjectName = safeName(subject.name, '未分类', 60)
    const date = fileStamp(video.createdAt)
    const suffix = video.id.split(':')[1]?.slice(-8) || sha1(video.id).slice(0, 8)
    return {
      subjectDir: join(root, subjectName),
      handbook: join(root, subjectName, '学习手册.docx'),
      video: join(root, '视频笔记', `${date}-${safeName(video.title, '课程笔记', 58)}-${suffix}.docx`),
      overview: join(root, '课程总览.docx'),
    }
  }

  async _saveDocs(video, subject, note, evidence, coverage) {
    if (!this.scriptPath || !this.python) throw new Error('Word 渲染器尚未配置')
    const paths = this._paths(video, subject)
    ensureDir(paths.subjectDir)
    ensureDir(join(this.config.libraryDir, '视频笔记'))

    const videoKey = `video:${video.id}`
    const oldVideo = this.store.getDocument(videoKey)
    const vv = buildVideoView({ video, subject, note, evidence, coverage })
    const videoOut = renderDocx({ python: this.python, scriptPath: this.scriptPath, data: vv, outPath: paths.video, expectedOldHash: oldVideo?.sha256 ?? null, backupDir: join(this.config.dataDir, 'backups', `video-${sha1(video.id).slice(0, 16)}`) })
    this.store.saveDocument({ key: videoKey, videoId: video.id, subjectId: subject.id, kind: 'video', path: videoOut.path, sha256: videoOut.sha256 })

    const notes = this.store.notesForSubject(subject.id)
    const hb = buildHandbookView({ subject, notes })
    const hk = `handbook:${subject.id}`
    const oldHb = this.store.getDocument(hk)
    const handbookOut = renderDocx({ python: this.python, scriptPath: this.scriptPath, data: hb, outPath: paths.handbook, expectedOldHash: oldHb?.sha256 ?? null, backupDir: join(this.config.dataDir, 'backups', `subject-${subject.id}`) })
    this.store.saveDocument({ key: hk, videoId: null, subjectId: subject.id, kind: 'handbook', path: handbookOut.path, sha256: handbookOut.sha256 })

    const subjects = this.store.listSubjects()
    const bySubject = new Map(subjects.map((s) => [s.id, this.store.notesForSubject(s.id).map((n) => n.video)]))
    const overview = buildOverviewView({ subjects, videosBySubject: bySubject })
    const oldOv = this.store.getDocument('overview')
    const ovOut = renderDocx({ python: this.python, scriptPath: this.scriptPath, data: overview, outPath: paths.overview, expectedOldHash: oldOv?.sha256 ?? null, backupDir: join(this.config.dataDir, 'backups', 'overview') })
    this.store.saveDocument({ key: 'overview', videoId: null, subjectId: null, kind: 'overview', path: ovOut.path, sha256: ovOut.sha256 })
    return { video: paths.video, handbook: paths.handbook, overview: paths.overview }
  }

  /** 取出本轮音频识别期间生成的增量草稿文本（作为终版整理上下文），并清理状态。 */
  takeIncrementalDraft() {
    const text = this._incrementalDraftText || ''
    this._incrementalDraftText = ''
    return text
  }

  _trackAsrProgress(video, segment) {
    if (!this.liveDraft || this.liveDraft.videoId !== video.id) return
    if (this.incrementalSession) return
    const live = this.liveDraft
    live.asrSegments = (Number(live.asrSegments) || 0) + 1
    live.asrTimeMs = Math.max(Number(live.asrTimeMs) || 0, Number(segment?.toMs) || Number(segment?.fromMs) || 0)
    live.asrChars = (Number(live.asrChars) || 0) + String(segment?.text || '').length
    const at = Date.now()
    if (this._asrProgressAt && at - this._asrProgressAt < 350) return
    this._asrProgressAt = at
    this.applyLiveEvent({ type: 'asr-progress', videoId: video.id, segments: live.asrSegments, timeMs: live.asrTimeMs, chars: live.asrChars })
  }

  _resolveVerifier() {
    if (this.verifier) return this.verifier
    if (this.analyzer && typeof this.analyzer.complete === 'function') {
      if (!this._autoVerifier || this._autoVerifier.analyzer !== this.analyzer) {
        this._autoVerifier = new ClaimVerifier({ analyzer: this.analyzer, config: this.config, log: this.log })
      }
      return this._autoVerifier
    }
    return null
  }

  /**
   * Claim 级证据核验与自动修订。校验失败只记录 failed/unverified，不让笔记生成失败，
   * 也绝不把未核验的结论静默标记为通过。
   */
  async _verifyNote({ video, note, evidence, snapshot }) {
    if (this.verificationMode === 'off' || this.verificationEnabled === false) {
      return { ...note, verification: createSkippedVerification('skipped', '尚未核验（证据核验未启用）。') }
    }
    const verifier = this._resolveVerifier()
    if (!verifier) {
      return { ...note, verification: createSkippedVerification('unavailable', '尚未核验（当前模型客户端不支持证据核验）。') }
    }
    try {
      const result = await verifier.verifyNote({ video, note, evidence, snapshot })
      if (!result || !result.note || !result.verification) throw new Error('核验器没有返回完整结果')
      return { ...result.note, verification: result.verification }
    } catch (error) {
      const detail = errorText(error)
      this.log(`claim verification crashed: ${detail}`)
      return { ...note, verification: buildFailedVerification(note, detail) }
    }
  }

  _resolveVlmConfig() {
    try {
      const cfg = this.getVlmConfig ? this.getVlmConfig() : null
      return cfg && typeof cfg === 'object' ? cfg : null
    } catch { return null }
  }

  _vlmInactive(vlmConfig, fallbackStatus, reason = '') {
    let status = fallbackStatus
    if (vlmConfig && vlmConfig.status && ['unconfigured', 'unavailable', 'disabled', 'skipped'].includes(vlmConfig.status)) status = vlmConfig.status
    return {
      status,
      engine: 'local-vlm',
      model: String(vlmConfig?.model || ''),
      frames: [],
      reason: String(reason || vlmConfig?.reason || '').slice(0, 300),
      warning: '',
      stats: null,
    }
  }

  _reportVlm(video, vlm) {
    try {
      if (typeof this.onVlmResult !== 'function') return
      this.onVlmResult({
        videoId: video?.id || '',
        status: String(vlm?.status || 'disabled'),
        reason: String(vlm?.reason || vlm?.warning || '').slice(0, 300),
        warning: String(vlm?.warning || '').slice(0, 300),
        count: Array.isArray(vlm?.frames) ? vlm.frames.length : 0,
        model: String(vlm?.model || ''),
      })
    } catch { /* 状态回传失败不影响笔记 */ }
  }

  /**
   * 本地画面文字与可选本地 VLM 画面解读取证。失败、缺少依赖、模型不可用或识别不到文字
   * 只记录状态，继续使用原有证据，绝不让画面处理阻断笔记流程或触发任务重试。
   */
  async _captureVision(video, snapshot) {
    const vlmConfig = this._resolveVlmConfig()
    if (this.visionMode === 'off' || this.visionEnabled === false) {
      const vlm = vlmConfig?.enabled
        ? { status: 'unavailable', engine: 'local-vlm', model: String(vlmConfig.model || ''), frames: [], reason: '画面采集已关闭', warning: '', stats: null }
        : this._vlmInactive(vlmConfig, 'disabled')
      snapshot.vision = { ok: true, status: 'disabled', engine: 'none', frames: [], vlm, reason: '' }
      this._reportVlm(video, vlm)
      return snapshot.vision
    }
    if (!this.frameCapture) {
      const vlm = vlmConfig?.enabled
        ? { status: 'unavailable', engine: 'local-vlm', model: String(vlmConfig.model || ''), frames: [], reason: '缺少本地画面采集依赖', warning: '', stats: null }
        : this._vlmInactive(vlmConfig, 'disabled')
      snapshot.vision = { ok: false, status: 'unavailable', engine: 'none', frames: [], vlm, reason: '本机未配置画面采集依赖（需要 yt-dlp、ffmpeg 与本地文字识别）' }
      this._reportVlm(video, vlm)
      return snapshot.vision
    }
    const vlmActive = Boolean(vlmConfig?.enabled && vlmConfig?.model && !vlmConfig?.preflightError)
    this._progress(video.id, 'frames', vlmActive ? '正在按画面变化提取文字与本地 VLM 画面解读' : '正在按画面变化提取 PPT、板书与代码文字', { title: video.title })
    this.log(`frame capture starting ${video.id}`)
    try {
      const result = await this.frameCapture(snapshot, vlmConfig)
      const frames = Array.isArray(result?.frames) ? result.frames : []
      const ok = result?.ok !== false
      const status = ok ? (result?.status || (frames.length ? 'ok' : 'no_text')) : 'failed'
      const vlm = result?.vlm && typeof result.vlm === 'object' ? result.vlm : this._vlmInactive(vlmConfig, 'disabled')
      snapshot.vision = {
        ok,
        status,
        engine: String(result?.engine || 'none'),
        frames: ok && frames.length ? frames : [],
        vlm,
        reason: String(result?.reason || result?.error || '').replace(/\s+/g, ' ').trim().slice(0, 300),
        stats: result?.stats && typeof result.stats === 'object' ? result.stats : null,
      }
      if (status === 'failed' && !snapshot.vision.reason) snapshot.vision.reason = '画面采集失败'
      this.log(`frame capture ${snapshot.vision.status} ${video.id}: frames=${snapshot.vision.frames.length} engine=${snapshot.vision.engine} vlm=${vlm.status} vlmFrames=${Array.isArray(vlm.frames) ? vlm.frames.length : 0}${snapshot.vision.reason ? ` reason=${snapshot.vision.reason}` : ''}`)
      this._reportVlm(video, vlm)
    } catch (error) {
      const detail = errorText(error)
      const vlm = vlmConfig?.enabled
        ? { status: 'failed', engine: 'local-vlm', model: String(vlmConfig.model || ''), frames: [], reason: detail.slice(0, 300), warning: '', stats: null }
        : this._vlmInactive(vlmConfig, 'disabled')
      snapshot.vision = { ok: false, status: 'failed', engine: 'none', frames: [], vlm, reason: detail.slice(0, 300), error: detail.slice(0, 300) }
      this._reportVlm(video, vlm)
      this.log(`frame capture failed ${video.id}: ${detail}`)
    }
    return snapshot.vision
  }

  /**
   * 取当前分 P 的资料。没有公开字幕时优先从视频声音本地转写；
   * 下载或转写异常必须向上抛出并交给任务重试，不能悄悄退化成“仅简介”的笔记。
   * 画面文字提取随后执行，失败只记录不抛出。
   */
  async _captureSnapshot(video) {
    const snapshot = await this.bili.snapshot({ bvid: video.bvid, aid: video.metadata?.aid, page: video.page })
    if (!snapshot.subtitles?.length && this.transcriber) {
      this._incrementalDraftText = ''
      const incrementalActive = this.incrementalMode !== 'off'
        && this.analyzer && typeof this.analyzer.incrementalDraft === 'function'
      this._prepareAsrLiveDraft(video)
      let session = null
      if (incrementalActive) {
        session = new IncrementalDraftSession({
          service: this, analyzer: this.analyzer, video, config: this.config, log: this.log,
        })
        this.incrementalSession = session
      }
      this._progress(video.id, 'transcribing', session
        ? '正在本地识别老师讲解，边听边整理随堂草稿'
        : '正在本地识别老师讲解', { title: video.title })
      this.log(`local transcription starting ${video.id}${session ? ' (incremental draft)' : ''}`)
      let asr
      try {
        asr = await this.transcriber(snapshot, {
          onSegment: (segment) => {
            if (session) session.push(segment)
            else this._trackAsrProgress(video, segment)
          },
        })
      } catch (error) {
        if (session) { session.abort(); this.incrementalSession = null }
        this._asrLiveVideoId = null
        this._incrementalDraftText = ''
        throw new Error(`没有公开字幕；尝试从视频声音本地识别时失败：${errorText(error)}`)
      }
      if (session) {
        session.complete()
        await session.drain()
        this._incrementalDraftText = session.draftText()
        this.incrementalSession = null
      } else if (this.liveDraft && this.liveDraft.videoId === video.id) {
        this.applyLiveEvent({
          type: 'asr-progress', videoId: video.id,
          segments: Number(this.liveDraft.asrSegments) || 0,
          timeMs: Number(this.liveDraft.asrTimeMs) || 0,
          chars: Number(this.liveDraft.asrChars) || 0,
        })
      }
      if (Array.isArray(asr) && asr.length) {
        snapshot.subtitles = asr
        snapshot.transcriptOrigin = 'asr'
        snapshot.availability = { ...(snapshot.availability || {}), transcript: true, transcriptCount: asr.length, transcriptOrigin: 'asr' }
        this.log(`local transcription ready ${video.id}: ${asr.length} cues`)
      } else if (this.transcriber) {
        this.log(`local transcription found no speech ${video.id}`)
      }
    }
    await this._captureVision(video, snapshot)
    return snapshot
  }

  async _process(videoId) {
    const job0 = this.store.getJob(videoId)
    if (!job0) throw new Error(`找不到任务：${videoId}`)
    const attempt = job0.attempts + 1
    this.store.updateJob(videoId, { state: 'processing', attempts: attempt, error: null })
    let video = this.store.updateVideo(videoId, { status: 'processing', error: null })
    this.activeVideoId = videoId
    this._progress(videoId, 'fetching', '正在读取视频简介、标签和互动资料', { title: video.title, startedAt: now(), attempt })
    try {
      let noteRow = this.store.getNote(videoId)
      let subject = video.subjectId ? this.store.getSubject(video.subjectId) : null
      let note, evidence, coverage, choice
      if (noteRow && subject) {
        note = noteRow.note
        evidence = noteRow.evidence
        coverage = video.coverage
        choice = { existing: subject, name: subject.name, isNew: false }
      } else {
        const snapshot = await this._captureSnapshot(video)
        // 身份以取到的分 P cid 为准；若与入队时不同，说明页面信息异常，不能悄悄写成另一课。
        if (String(snapshot.cid) !== String(video.cid)) throw new PermanentError(`分 P 标识不一致（${video.cid} → ${snapshot.cid}），已停止以免更新错课`)
        evidence = buildEvidence(snapshot)
        coverage = coverageReport(snapshot, evidence)
        this._progress(videoId, 'evidence', '资料已就绪，正在确认课程主题与学科', {
          title: snapshot.title || video.title,
          counts: {
            transcript: evidence.filter((e) => e.kind === 'transcript').length,
            frames: evidence.filter((e) => e.kind === 'frame').length,
            vlm: evidence.filter((e) => e.kind === 'vlm').length,
            danmaku: evidence.filter((e) => e.kind === 'danmaku').length,
            comments: evidence.filter((e) => e.kind === 'comment').length,
            description: evidence.some((e) => e.kind === 'description'),
          },
          transcriptSource: coverage.transcriptSource,
          frameStatus: coverage.frameStatus,
          frameRange: coverage.frameRange,
          frameReason: coverage.frameReason,
          vlmStatus: coverage.vlmStatus,
          vlmRange: coverage.vlmRange,
          vlmReason: coverage.vlmReason || coverage.vlmWarning,
        })
        if (!coverage.transcriptAvailable && !coverage.descriptionAvailable && !coverage.frameAvailable && !coverage.vlmAvailable) {
          await this._saveSnapshot(videoId, snapshot)
          video = this.store.updateVideo(videoId, { coverage, status: 'needs_review', title: snapshot.title || video.title, metadata: { ...video.metadata, tags: snapshot.tags, snapshotSavedAt: now() } })
          throw new PermanentError('没有可用的讲解字幕、视频简介、画面文字或画面解读，只能取得观众讨论；未生成知识笔记')
        }
        const classification = await this.analyzer.classify({
          title: snapshot.title || video.title, tags: snapshot.tags, desc: snapshot.desc,
          existingSubjects: this.store.listSubjects(), snapshot,
        })
        await this._saveSnapshot(videoId, snapshot)
        video = this.store.updateVideo(videoId, {
          coverage, title: snapshot.title || video.title, author: snapshot.owner || video.author,
          durationMs: (snapshot.durationSec || 0) * 1000,
          metadata: { ...video.metadata, aid: snapshot.aid, tags: snapshot.tags, stat: snapshot.stat, pubdate: snapshot.pubdate, tname: snapshot.tname },
        })
        if (!classification.isCourse) {
          this.store.updateVideo(videoId, { status: 'ignored', error: classification.reason || null })
          this.store.updateJob(videoId, { state: 'ignored', error: null })
          this.log(`ignored non-course ${videoId}: ${classification.reason || ''}`)
          return { status: 'ignored' }
        }
        choice = this._chooseSubject(classification)
        const liveTitle = snapshot.title || video.title
        const earlyLive = this.liveDraft && this.liveDraft.videoId === videoId
          && this._asrLiveVideoId === videoId && !['revised', 'failed'].includes(this.liveDraft.status)
        if (earlyLive) {
          this.liveDraft.title = liveTitle
          this.liveDraft.subject = choice.name
          const hasParts = (this.liveDraft.parts || []).some((part) => part.text || part.status === 'error')
          if (hasParts) {
            this.liveDraft.message = '随堂草稿持续随讲解更新；完整听完后统一修订终版'
            if (this.liveDraft.status === 'listening') this.liveDraft.status = 'preparing'
          } else {
            this.liveDraft.message = '资料已就绪，正在把讲解整理成知识结构'
            if (this.liveDraft.status === 'listening') this.liveDraft.status = 'preparing'
          }
          this._emitLive()
        } else {
          this.beginLiveDraft({ videoId, title: liveTitle, subject: choice.name })
        }
        this._asrLiveVideoId = null
        const preDraftText = this.takeIncrementalDraft()
        this._progress(videoId, 'summarizing', preDraftText
          ? '边听边整理：正在对照完整讲解校正随堂草稿'
          : '边听边整理：正在把讲解和观众讨论整理成知识结构', { title: liveTitle, subject: choice.name })
        const analysis = await this.analyzer.analyze({
          video: { ...video, title: liveTitle },
          snapshot, evidence, coverage,
          existingSubjects: this.store.listSubjects(),
          classification: { ...classification, subjectLabel: choice.name },
          preDraftText,
          onLive: (event) => this.applyLiveEvent(event),
        })
        note = analysis.note
        note.finalVersion = true
        note.revisedFromDraft = Boolean(this.liveDraft?.parts?.some((part) => part.text))
        note.evidenceIds = evidence.map((e) => e.id)
        note.coverageNote = analysis.coverage.note
        coverage = analysis.coverage
        this._progress(videoId, 'verifying', '正在逐条核验知识结论与证据', { title: snapshot.title || video.title, subject: choice.name })
        note = await this._verifyNote({ video: { ...video, title: snapshot.title || video.title }, note, evidence, snapshot })
        subject = this._ensureSubject(choice, [...(classification.keywords || []), ...(note.keywords || [])])
        this.store.saveNote({ videoId, subjectId: subject.id, note, evidence })
        video = this.store.updateVideo(videoId, { subjectId: subject.id, coverage, status: 'noted' })
        noteRow = this.store.getNote(videoId)
        this._progress(videoId, 'validating', '正在核对知识要点的证据引用', { title: video.title, subject: subject.name })
      }

      video = this.store.getVideo(videoId)
      if (!subject) subject = this.store.getSubject(video.subjectId)
      if (!subject) throw new PermanentError('缺少学科，无法生成手册')
      this._progress(videoId, 'rendering', '正在生成 Word 知识笔记和学科手册', { title: video.title, subject: subject.name })
      const docs = await this._saveDocs(video, subject, note, evidence, coverage)
      video = this.store.updateVideo(videoId, { status: 'rendered' })
      let delivery = { status: 'delivered', mode: 'none' }
      if (this.deliver) delivery = await this.deliver({ video, subject, note, evidence, coverage, docs })
      if (delivery?.memory?.status) this.store.saveMemory(videoId, delivery.memory)
      if (delivery?.status === 'deferred') {
        this.store.updateJob(videoId, { state: 'retry', error: '会话投递排队中', nextAt: now() + this.config.retryBaseMs })
        this.store.updateVideo(videoId, { status: 'rendered' })
        return { status: 'retry' }
      }
      this.store.updateVideo(videoId, { status: 'delivered', error: null })
      this.store.updateJob(videoId, { state: 'done', error: null })
      this.applyLiveEvent({ type: 'revised', videoId })
      this._progress(videoId, 'completed', '知识笔记已生成', { title: video.title, subject: subject.name, docs, noteReady: true })
      this.log(`delivered ${videoId} → ${docs.video}`)
      return { status: 'delivered', docs }
    } catch (error) {
      const text = errorText(error)
      const permanent = Boolean(error?.permanent)
      const exhausted = attempt >= this.config.maxAttempts
      const state = permanent || exhausted ? 'failed' : 'retry'
      this.store.updateJob(videoId, {
        state, error: text, attempts: attempt,
        nextAt: state === 'retry' ? now() + this.config.retryBaseMs * Math.pow(2, Math.max(0, attempt - 1)) : now(),
      })
      this.store.updateVideo(videoId, { status: state === 'retry' ? 'waiting_retry' : 'failed', error: text })
      this.failLiveDraft(videoId, text)
      this._progress(videoId, 'error', text, { title: video.title, error: text })
      this.log(`process failed ${videoId} attempt=${attempt}: ${text}`)
      if (!permanent && error?.stack) this.log(String(error.stack).split('\n').slice(0, 8).join(' | '))
      return { status: state, error: text }
    } finally {
      this.activeVideoId = null
    }
  }

  async _saveSnapshot(videoId, snapshot) {
    const { atomicWrite } = await import('./util.js')
    atomicWrite(join(this.config.dataDir, 'snapshots', `${sha1(videoId)}.json`), JSON.stringify(snapshot, null, 2))
  }

  async tick() {
    if (this.busy || this.store.paused) return
    const due = this.store.dueJobs(now(), 1)
    if (!due.length) return
    this.busy = true
    try {
      await this._process(due[0])
    } finally {
      this.busy = false
    }
  }

  retry(videoId) {
    const job = this.store.getJob(videoId)
    const video = this.store.getVideo(videoId)
    if (!job || !video) return { ok: false, message: `没有这个任务：${videoId}` }
    if (!['failed', 'retry'].includes(job.state)) return { ok: false, message: `任务当前状态为 ${job.state}，无需重试` }
    this.store.updateJob(videoId, { state: 'queued', attempts: 0, error: null, nextAt: now() })
    this.store.updateVideo(videoId, { status: 'queued', error: null })
    return { ok: true, message: `已重新排队：${video.title}` }
  }

  status() {
    const stats = this.store.stats()
    const subjects = this.store.listSubjects().map((s) => ({ id: s.id, name: s.name, keywords: s.keywords, videos: this.store.notesForSubject(s.id).length }))
    const jobs = this.store.listJobs(12).map((j) => {
      const v = this.store.getVideo(j.videoId)
      return { ...j, title: v?.title || '', subject: v?.subjectId || null, status: v?.status || null }
    })
    return {
      ok: true,
      enabled: this.config.enabled,
      paused: this.store.paused,
      libraryDir: this.config.libraryDir,
      dataDir: this.config.dataDir,
      activeVideoId: this.activeVideoId,
      lastObservation: this.lastObservation,
      stats,
      subjects,
      jobs,
    }
  }
}
