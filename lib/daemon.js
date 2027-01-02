import { createServer } from 'node:http'
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, appendFileSync, rmSync, rmdirSync } from 'node:fs'
import { basename, dirname, extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveConfig } from './config.js'
import { TraceStore } from './db.js'
import { BiliClient } from './bili.js'
import { HttpChatAnalyzer, testProvider } from './http-analyzer.js'
import { CourseTraceService } from './service.js'
import { RuntimeSettings, ProviderSettings } from './runtime-settings.js'
import { WindowsSecretStore } from './secrets.js'
import { ForegroundObserver } from './observer.js'
import { FOREGROUND_PS1 } from './foreground.js'
import { findPython, buildVideoView, buildHandbookView, buildOverviewView, renderDocx, existingHash } from './document.js'
import { createLocalTranscriber } from './transcribe.js'
import { createFrameCapture, detectVisionDeps } from './vision.js'
import { LocalVlmSettings, normalizeLocalVlmBaseUrl, testLocalVlm } from './vlm.js'
import { KbIndex } from './kb.js'
import { KbAsker } from './ask.js'
import { KnowledgeGraph } from './graph.js'
import { GraphBuilder } from './graph-builder.js'
import { StudyStore } from './study.js'
import { buildEvidence, coverageReport } from './evidence.js'
import { errorText, ensureDir, now, readJson, sha1, within, safeName } from './util.js'

const here = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(here, '..')
const PUBLIC = join(ROOT, 'public')

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8',
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) })
  res.end(body)
}

function sendText(res, status, text, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...headers })
  res.end(text)
}

async function readBody(req, limit = 65536) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('请求内容过大')
    chunks.push(chunk)
  }
  if (!size) return {}
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new Error('请求体不是合法 JSON') }
}

function relativeTimeSafe(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export class CourseTraceDaemon {
  constructor(rawConfig = {}, { log = null } = {}) {
    this.config = resolveConfig(rawConfig)
    ensureDir(this.config.dataDir); ensureDir(this.config.libraryDir)
    this.logPath = join(this.config.dataDir, 'coursetrace.log')
    this.log = log || ((message) => {
      try { appendFileSync(this.logPath, `[${new Date().toISOString()}] ${message}\n`, 'utf8') } catch { /* ignore */ }
    })
    this.store = new TraceStore(join(this.config.dataDir, 'coursetrace.db'))
    this.store.db.exec('PRAGMA busy_timeout = 5000')
    this.settings = new RuntimeSettings(this.store, { ...this.config, vision: this.config.vision !== 'off', verification: this.config.verification !== 'off' })
    this.secrets = new WindowsSecretStore(join(this.config.dataDir, 'model-key.bin'))
    this.provider = new ProviderSettings(this.store, this.secrets)
    this.localVlm = new LocalVlmSettings(this.store)
    this.vlmLast = null
    this.kb = null
    this.kbError = ''
    this.kbLastSync = null
    this.askBusy = false
    this.graph = null
    this.graphError = ''
    this.graphInfo = null
    this.graphBuild = { running: false, stage: 'idle', total: 0, done: 0, current: '', message: '', error: '' }
    this.graphBuildPromise = null
    this.study = null
    this.studyError = ''
    this.studyInfo = null
    this.studyGenerate = { running: false, stage: 'idle', total: 0, done: 0, current: '', message: '', error: '', result: null }
    this.studyGeneratePromise = null
    this.python = findPython(this.config.pythonPath)
    this.scriptPath = join(ROOT, 'scripts', 'render_docx.py')
    this.transcriber = createLocalTranscriber({ rootDir: dirname(this.config.dataDir), config: this.config, python: this.python, scriptPath: join(ROOT, 'scripts', 'transcribe.py'), log: this.log })
    this.visionDeps = detectVisionDeps(dirname(this.config.dataDir))
    this.frameCapture = createFrameCapture({ rootDir: dirname(this.config.dataDir), config: this.config, python: this.python, scriptPath: join(ROOT, 'scripts', 'capture_frames.py'), log: this.log, deps: this.visionDeps })
    this.bili = new BiliClient()
    this.progress = null
    this.progressAt = 0
    this.clients = new Set()
    this.broadcastTimer = null
    this.workerTimer = null
    this.stateRevision = 0
    this.stopping = false
    this.server = null
    this.port = null
    this.runtimeFile = join(this.config.dataDir, 'runtime.json')
    // Windows PowerShell 5.1 会把没有 BOM 的 UTF-8 脚本按系统代码页读取，
    // 导致中文客户端进程名变成乱码、后台窗口候选被静默过滤。BOM 保证脚本按 UTF-8 解析。
    writeFileSync(join(this.config.dataDir, 'foreground.ps1'), '\uFEFF' + FOREGROUND_PS1, 'utf8')
    this._configureAnalyzer()
    const initialSettings = this.settings.get()
    this.service = new CourseTraceService({
      store: this.store, config: this.config, bili: this.bili, analyzer: this.analyzer,
      deliver: null, scriptPath: this.scriptPath, python: this.python, transcriber: this.transcriber,
      frameCapture: this.frameCapture, visionEnabled: initialSettings.vision,
      verificationEnabled: initialSettings.verification,
      getVlmConfig: () => this.localVlm.captureConfig(),
      onVlmResult: (info) => { this.vlmLast = { ...info, at: now() }; this.log(`local vlm result status=${info.status} count=${info.count}${info.reason ? ` reason=${info.reason}` : ''}`); this.changed() },
      log: this.log, onProgress: (event) => this._progress(event),
      onLive: (live) => this._broadcastLive(live),
    })
    this.observer = new ForegroundObserver({
      service: this.service, store: this.store, config: this.config, log: this.log,
      onChange: () => this.changed(), pollForeground: null, nowFn: Date.now,
    })
    const saved = initialSettings
    this.observer.intervalMs = saved.pollIntervalMs
    this.observer.stablePolls = saved.stablePolls
    this.observer.current.requiredPolls = saved.stablePolls
    this.config.stablePolls = saved.stablePolls
  }

  _configureAnalyzer() {
    this.analyzer = null
    if (!this.provider.configured()) return
    this.analyzer = new HttpChatAnalyzer(this.config, this.provider.get(), this.provider.key())
  }

  _progress(event) {
    const previous = this.progress?.videoId === event.videoId ? this.progress : {}
    this.progress = { ...previous, ...event }
    this.progressAt = now()
    this.changed()
  }

  changed() {
    if (this.stopping || this.broadcastTimer) return
    this.broadcastTimer = setTimeout(() => {
      this.broadcastTimer = null
      this._broadcast()
    }, 70)
    if (typeof this.broadcastTimer.unref === 'function') this.broadcastTimer.unref()
  }

  _broadcast() {
    if (!this.clients.size) return
    let payload
    try { payload = JSON.stringify(this.state()) } catch { return }
    const frame = `event: state\ndata: ${payload}\n\n`
    for (const res of [...this.clients]) {
      if (res.destroyed || res.writableEnded) { this.clients.delete(res); continue }
      try { res.write(frame) } catch { this.clients.delete(res); try { res.destroy() } catch { /* ignore */ } }
    }
  }

  _broadcastLive(live = this.service?.liveDraft) {
    if (!live || !this.clients.size) return
    let payload
    try { payload = JSON.stringify(live) } catch { return }
    const frame = `event: live\ndata: ${payload}\n\n`
    for (const res of [...this.clients]) {
      if (res.destroyed || res.writableEnded) { this.clients.delete(res); continue }
      try { res.write(frame) } catch { this.clients.delete(res); try { res.destroy() } catch { /* ignore */ } }
    }
  }

  _journal() {
    const rows = this.store.db.prepare(`
      SELECT v.id, v.title, v.part, v.subject_id, v.created_at, n.note, s.name AS subject_name, se.session_id, se.status AS session_status
      FROM notes n JOIN videos v ON v.id=n.video_id LEFT JOIN subjects s ON s.id=n.subject_id
      LEFT JOIN sessions se ON se.video_id=n.video_id
      ORDER BY n.updated_at DESC LIMIT 30
    `).all()
    return rows.map((r) => {
      let note = {}
      try { note = JSON.parse(r.note) } catch { /* ignore */ }
      return {
        videoId: r.id, title: r.title, part: r.part || '', subjectId: r.subject_id, subject: r.subject_name || '未分类', createdAt: r.created_at,
        summary: note.summary || '', takeaways: (note.takeaways || []).slice(0, 3),
        keywords: (note.keywords || []).slice(0, 6), hasSession: Boolean(r.session_id), sessionStatus: r.session_status || 'pending',
        verificationStatus: note.verification?.status || null,
      }
    })
  }

  _jobs() {
    const rows = this.store.db.prepare(`
      SELECT j.*, v.title, v.part, v.subject_id, v.status AS video_status, s.name AS subject_name, se.session_id, se.status AS session_status
      FROM jobs j JOIN videos v ON v.id=j.video_id LEFT JOIN subjects s ON s.id=v.subject_id
      LEFT JOIN sessions se ON se.video_id=j.video_id ORDER BY j.updated_at DESC LIMIT 12
    `).all()
    return rows.map((r) => ({
      videoId: r.video_id, title: r.title || '未命名课程', part: r.part || '', state: r.state, attempts: r.attempts, error: r.error || null,
      createdAt: r.created_at, updatedAt: r.updated_at, nextAt: r.next_at, status: r.video_status,
      subject: r.subject_name || null, sessionId: r.session_id || null, sessionStatus: r.session_status || null,
    }))
  }

  _kb() {
    if (this.kb) return this.kb
    if (this.kbError) return null
    try {
      this.kb = new KbIndex(join(this.config.dataDir, 'kb-index.sqlite'))
      return this.kb
    } catch (error) {
      this.kbError = errorText(error)
      this.log(`kb index unavailable: ${this.kbError}`)
      return null
    }
  }

  _kbState() {
    const storeStats = this.store.stats()
    const info = this.kbLastSync || {}
    return {
      notes: storeStats.notes,
      indexedNotes: Number(info.notes) || 0,
      chunks: Number(info.chunks) || 0,
      indexedAt: info.syncedAt || null,
      available: !this.kbError,
      error: this.kbError || '',
    }
  }

  /** 增量同步索引；失败只记录状态，不影响笔记生成和页面浏览。 */
  kbSync() {
    const index = this._kb()
    if (!index) throw new Error(`本地检索索引不可用：${this.kbError || '初始化失败'}`)
    try {
      const info = index.sync(this.store)
      this.kbLastSync = info
      return info
    } catch (error) {
      this.kbError = errorText(error)
      this.log(`kb index sync failed: ${this.kbError}`)
      throw error
    }
  }

  kbStatus() {
    let info = this.kbLastSync
    try {
      const index = this._kb()
      if (index) {
        const stats = index.stats()
        const notes = this.store.stats().notes
        info = { ...stats, syncedAt: stats.indexedAt, upToDate: stats.notes === notes }
      }
    } catch (error) {
      this.kbError = errorText(error)
    }
    return {
      ok: !this.kbError,
      kb: {
        ...this._kbState(),
        indexedNotes: Number(info?.notes) || 0,
        chunks: Number(info?.chunks) || 0,
        indexedAt: info?.indexedAt || info?.syncedAt || null,
        upToDate: Boolean(info?.upToDate ?? (info && info.notes === this.store.stats().notes)),
      },
    }
  }

  async kbRebuild() {
    const index = this._kb()
    if (!index) throw new Error(`本地检索索引不可用：${this.kbError || '初始化失败'}`)
    const info = index.rebuild(this.store)
    this.kbLastSync = { ...info, syncedAt: info.syncedAt || now() }
    this.kbError = ''
    this.changed()
    return { ok: true, kb: this._kbState(), message: `已重建本地检索索引：${info.notes} 篇笔记，${info.chunks} 个片段。` }
  }

  async ask(question, history = []) {
    if (this.askBusy) return { ok: false, status: 'busy', error: '上一个问题还在处理中，请稍候再试', message: '上一个问题还在处理中，请稍候再试' }
    this.askBusy = true
    try {
      const index = this._kb()
      if (!index) {
        return { ok: false, status: 'index_failed', error: '本地检索索引不可用', message: `本地检索索引不可用：${this.kbError || '初始化失败'}` }
      }
      let syncInfo
      try {
        syncInfo = index.sync(this.store)
        this.kbLastSync = syncInfo
        this.kbError = ''
      } catch (error) {
        const detail = errorText(error)
        this.kbError = detail
        this.log(`kb sync failed before ask: ${detail}`)
        return {
          ok: false, status: 'index_failed',
          error: '本地检索索引同步失败',
          message: `本地检索索引尚未就绪：${String(detail).slice(0, 160)}`,
        }
      }
      if (!syncInfo.notes && !this.store.stats().notes) {
        return {
          ok: true, status: 'no_notes', answered: false,
          answer: '知识库里还没有已整理的笔记，暂时无法回答问题。',
          message: '知识库里还没有已整理的笔记，先整理一节课程再提问。',
          sources: [], caveats: [], related: [], conflict: false, insufficient: false,
        }
      }
      const asker = new KbAsker({
        index,
        getAnalyzer: () => this.analyzer,
        expandQuery: (q) => this._expandQueryWithGraph(q),
        log: this.log,
        timeoutMs: Math.min(Math.max(Number(this.config.askTimeoutMs) || 90000, 5000), 180000),
      })
      const result = await asker.ask({ question, history })
      this.log(`ask status=${result.status} sources=${result.sources?.length || 0} durationMs=${result.durationMs || 0}`)
      this.changed()
      return result
    } finally {
      this.askBusy = false
    }
  }

  _study() {
    if (this.study) return this.study
    try {
      this.study = new StudyStore(join(this.config.dataDir, 'study.sqlite'))
      this.studyError = ''
      return this.study
    } catch (error) {
      this.studyError = errorText(error)
      this.log(`study store unavailable: ${this.studyError}`)
      return null
    }
  }

  _studyGenerateState() {
    const g = this.studyGenerate || {}
    return {
      running: Boolean(g.running), stage: g.stage || 'idle', total: Number(g.total) || 0,
      done: Number(g.done) || 0, current: g.current || '', message: g.message || '',
      startedAt: g.startedAt || null, error: g.error || '', result: g.result || null,
    }
  }

  _studyState() {
    const info = this.studyInfo || {}
    return {
      available: !this.studyError,
      loaded: Boolean(this.studyInfo),
      ...info,
      generate: this._studyGenerateState(),
      error: this.studyError || info.error || '',
    }
  }

  _studyStatusData(now = Date.now()) {
    const study = this._study()
    if (!study) return null
    const status = study.status(this.store, now)
    this.studyInfo = status
    return status
  }

  studyStatus() {
    const study = this._study()
    if (!study) return { ok: false, error: this.studyError || '复习数据库不可用', study: this._studyState() }
    try {
      const status = this._studyStatusData()
      return { ok: true, study: { ...this._studyState(), ...status, generate: this._studyGenerateState() } }
    } catch (error) {
      this.studyError = errorText(error)
      this.log(`study status failed: ${this.studyError}`)
      return { ok: false, error: this.studyError, study: this._studyState() }
    }
  }

  startStudyGenerate({ mode = 'local', videoId = null } = {}) {
    const study = this._study()
    if (!study) return { ok: false, status: 'unavailable', error: this.studyError || '复习数据库不可用' }
    const normalizedMode = mode === 'ai' ? 'ai' : 'local'
    if (normalizedMode === 'local') {
      const result = study.generateLocal(this.store, { videoId: videoId || null, now: Date.now() })
      const status = this._studyStatusData()
      this.log(`study cards generated mode=local created=${result.created} updated=${result.updated} skipped=${result.skipped}`)
      this.changed()
      return { ok: true, mode: 'local', result, study: { ...this._studyState(), ...status, generate: this._studyGenerateState() } }
    }
    if (this.studyGenerate?.running) return { ok: false, status: 'busy', error: 'AI 题目正在生成中，请稍候' }
    if (!this.analyzer || typeof this.analyzer.complete !== 'function') {
      return { ok: false, status: 'model_unavailable', error: '尚未配置可用的文字模型，无法生成 AI 题目；已有卡片不会改变' }
    }
    const startedAt = Date.now()
    this.studyGenerate = { running: true, stage: 'preparing', total: 0, done: 0, current: '', message: '正在准备生成题目', startedAt, error: '', result: null }
    this.changed()
    const timeoutMs = Math.min(Math.max(Number(this.config.studyTimeoutMs) || 120000, 5000), 300000)
    this.studyGeneratePromise = (async () => {
      try {
        const result = await study.generateWithModel(this.store, this.analyzer, {
          videoId: videoId || null, now: startedAt, timeoutMs,
          onProgress: (progress) => { this.studyGenerate = { ...this.studyGenerate, running: true, ...progress, error: '' }; this.changed() },
        })
        const status = this._studyStatusData()
        this.studyGenerate = {
          ...this.studyGenerate, running: false, stage: 'done', current: '',
          message: `AI 题目生成完成：新增 ${result.created} 张，更新 ${result.updated} 张${result.skipped ? `，跳过 ${result.skipped} 个无效题目` : ''}`,
          error: '', result,
        }
        this.studyInfo = status || this.studyInfo
        this.log(`study cards generated mode=ai created=${result.created} updated=${result.updated} skipped=${result.skipped}`)
      } catch (error) {
        const detail = errorText(error)
        this.studyGenerate = { ...this.studyGenerate, running: false, stage: 'error', error: detail, message: `AI 题目生成失败：${detail}` }
        this.log(`study ai generation failed: ${detail}`)
      } finally {
        this.studyGeneratePromise = null
        this.changed()
      }
    })()
    return { ok: true, started: true, mode: 'ai', status: 'generating', message: '已开始生成 AI 题目', study: this._studyState() }
  }

  _graphFile() {
    return join(this.config.dataDir, 'knowledge-graph.sqlite')
  }

  _graph() {
    if (this.graph) return this.graph
    try {
      this.graph = new KnowledgeGraph(this._graphFile())
      this.graphError = ''
      return this.graph
    } catch (error) {
      this.graphError = errorText(error)
      this.log(`knowledge graph unavailable: ${this.graphError}`)
      return null
    }
  }

  _graphState() {
    const info = this.graphInfo || {}
    const build = this.graphBuild || {}
    return {
      available: !this.graphError,
      built: Boolean(info.builtAt || Number(info.nodes) > 0),
      nodes: Number(info.nodes) || 0,
      edges: Number(info.edges) || 0,
      allEdges: Number(info.allEdges ?? info.edges) || 0,
      ignoredEdges: Number(info.ignoredEdges) || 0,
      sources: Number(info.sources) || 0,
      processedNotes: Number(info.processedNotes) || 0,
      builtAt: info.builtAt || null,
      mergeCandidates: Number(info.mergeCandidates) || 0,
      needsUpdate: info.needsUpdate ?? null,
      plan: info.plan || null,
      lastError: info.lastError || '',
      building: Boolean(build.running),
      progress: {
        running: Boolean(build.running), stage: build.stage || 'idle', total: Number(build.total) || 0,
        done: Number(build.done) || 0, current: build.current || '', message: build.message || '',
        startedAt: build.startedAt || null, result: build.result || null,
      },
      error: this.graphError || build.error || info.lastError || '',
    }
  }

  graphStatus() {
    const graph = this._graph()
    if (!graph) return { ok: false, error: this.graphError || '本地知识图谱存储不可用', graph: this._graphState() }
    try {
      const plan = graph.planNotes(this.store)
      const stats = graph.stats()
      const pending = { added: plan.added.length, changed: plan.changed.length, deleted: plan.deleted.length, unchanged: plan.unchanged }
      this.graphInfo = { ...stats, plan: pending, needsUpdate: pending.added + pending.changed + pending.deleted > 0 }
      this.graphError = ''
      return { ok: true, graph: { ...this._graphState(), plan: pending } }
    } catch (error) {
      this.graphError = errorText(error)
      this.log(`graph status failed: ${this.graphError}`)
      return { ok: false, error: this.graphError, graph: this._graphState() }
    }
  }

  startGraphBuild({ force = false } = {}) {
    if (this.graphBuild?.running) {
      return { ok: false, status: 'busy', error: '图谱正在构建中，请稍候再试', graph: this._graphState() }
    }
    const graph = this._graph()
    if (!graph) return { ok: false, status: 'unavailable', error: this.graphError || '本地知识图谱存储不可用', graph: this._graphState() }
    this.graphBuild = { running: true, stage: 'preparing', total: 0, done: 0, current: '', message: '正在准备构建图谱', startedAt: now(), error: '', result: null }
    this.changed()
    const timeoutMs = Math.min(Math.max(Number(this.config.graphTimeoutMs) || 120000, 5000), 300000)
    const builder = new GraphBuilder({
      store: this.store, graph, analyzer: this.analyzer, timeoutMs, log: this.log,
      onProgress: (progress) => {
        this.graphBuild = { ...this.graphBuild, running: true, ...progress, error: '' }
        this.changed()
      },
    })
    this.graphBuildPromise = (async () => {
      try {
        const result = await builder.build({ force: Boolean(force) })
        const stats = graph.stats()
        this.graphInfo = { ...stats, needsUpdate: false, plan: { added: 0, changed: 0, deleted: 0, unchanged: stats.processedNotes } }
        this.graphError = ''
        this.graphBuild = {
          ...this.graphBuild, running: false, stage: 'done', current: '',
          message: result.alreadyUpToDate ? '图谱已是最新' : `图谱已更新：处理 ${result.updated} 篇笔记${result.removed ? `，清理 ${result.removed} 篇已删除笔记` : ''}`,
          error: '', result: { updated: result.updated, removed: result.removed, nodes: stats.nodes, edges: stats.edges, truncated: Boolean(result.truncated) },
        }
        this.log(`graph built updated=${result.updated} removed=${result.removed} nodes=${stats.nodes} edges=${stats.edges}`)
      } catch (error) {
        const detail = errorText(error)
        this.graphBuild = { ...this.graphBuild, running: false, stage: 'error', error: detail, message: `图谱构建失败：${detail}` }
        try { this.graphInfo = { ...(this.graphInfo || {}), ...graph.stats() } } catch { /* keep previous info */ }
        this.log(`graph build failed: ${detail}`)
      } finally {
        this.graphBuildPromise = null
        this.changed()
      }
    })()
    return { ok: true, started: true, status: 'building', message: '已开始构建图谱', graph: this._graphState() }
  }

  _expandQueryWithGraph(question) {
    try {
      if (!this.graph && !existsSync(this._graphFile())) return []
      const graph = this._graph()
      if (!graph) return []
      const info = this.graphInfo || graph.stats()
      if (!Number(info.nodes)) return []
      return graph.expandTerms(question)
    } catch { return [] }
  }

  _localVlmState() {
    const view = this.localVlm.publicView()
    let status = 'disabled'
    let reason = ''
    if (view.enabled) {
      if (!view.configured) {
        status = 'unconfigured'
        reason = view.local ? '未配置本地 VLM 模型名' : '本地 VLM 地址必须是回环地址'
      } else if (this.vlmLast && this.vlmLast.status) {
        const last = this.vlmLast.status
        if (last === 'ok') { status = 'ok'; reason = this.vlmLast.warning || '' }
        else if (['failed', 'unavailable', 'empty', 'unconfigured', 'skipped'].includes(last)) {
          status = 'unavailable'
          reason = this.vlmLast.reason || '上次调用本地 VLM 失败'
        } else status = 'configured'
      } else status = 'configured'
    }
    return {
      ...view,
      status,
      reason,
      lastStatus: this.vlmLast?.status || null,
      lastReason: this.vlmLast?.reason || '',
      lastWarning: this.vlmLast?.warning || '',
      lastFrames: Number(this.vlmLast?.count) || 0,
      lastAt: this.vlmLast?.at || null,
    }
  }

  _verificationState(settings) {
    const mode = this.config.verification
    const available = Boolean((this.analyzer && typeof this.analyzer.complete === 'function') || this.service?.verifier)
    return {
      mode,
      enabled: mode !== 'off' && settings.verification !== false,
      available,
    }
  }

  _visionState(settings) {
    const mode = this.config.vision
    const capture = this.frameCapture
    const engine = !capture ? 'none' : (this.visionDeps?.hasRapidOcr ? 'rapidocr' : (process.platform === 'win32' ? 'windows-ocr' : 'none'))
    let reason = ''
    if (mode === 'off') reason = '配置中已关闭画面理解'
    else if (!capture) reason = this.visionDeps?.reason || '本机缺少画面采集依赖'
    const enabled = mode !== 'off' && settings.vision !== false
    return {
      mode,
      available: Boolean(capture),
      enabled,
      active: enabled && Boolean(capture),
      engine,
      reason,
      maxFrames: this.config.visionMaxFrames,
      maxMinutes: this.config.visionMaxMinutes,
    }
  }

  state() {
    const settings = this.settings.get()
    const provider = this.provider.publicView()
    const progress = this.progress && (this.progress.videoId === this.service.activeVideoId || this.progress.videoId) ? this.progress : null
    const jobs = this._jobs()
    const notes = this._journal()
    return {
      // 每次真正生成状态时单调递增。页面可据此丢弃晚到的旧响应，并在状态长时间
      // 没有到达时主动补拉，不必依赖某一种长连接始终可靠。
      stateRevision: ++this.stateRevision,
      serverTime: Date.now(),
      app: { name: 'CourseTrace', version: '0.9.1', pid: process.pid, startedAt: this.startedAt || null },
      settings,
      provider: { ...provider, ready: Boolean(this.analyzer), checking: false },
      transcription: { available: Boolean(this.transcriber), mode: this.config.transcription },
      vision: this._visionState(settings),
      localVlm: this._localVlmState(),
      kb: this._kbState(),
      graph: this._graphState(),
      study: this._studyState(),
      verification: this._verificationState(settings),
      observer: this.observer.snapshot(),
      progress: progress ? { ...progress, active: this.service.activeVideoId === progress.videoId } : null,
      live: this.service.liveDraft || null,
      jobs, notes, latestNoteId: notes[0]?.videoId || null,
      stats: this.store.stats(), libraryDir: this.config.libraryDir,
    }
  }

  note(videoId) {
    const row = this.store.getNote(videoId)
    if (!row) return null
    const video = this.store.getVideo(videoId)
    const subject = this.store.getSubject(row.subjectId)
    const view = buildVideoView({ video, subject, note: row.note, evidence: row.evidence, coverage: video.coverage })
    const doc = this.store.getDocument(`video:${videoId}`)
    const session = this.store.getSession(videoId)
    return { ...view, videoId, job: this.store.getJob(videoId), documentId: doc ? `video:${videoId}` : null, session: session ? { id: session.sessionId, status: session.status, stale: row.updatedAt > session.updatedAt } : null }
  }

  sectionDocument(videoId, index) {
    const row = this.store.getNote(videoId)
    const video = this.store.getVideo(videoId)
    const doc = this.store.getDocument(`video:${videoId}`)
    if (!row || !video || !doc) throw new Error('没有这份可下载的知识点笔记')
    const subject = this.store.getSubject(row.subjectId)
    const view = buildVideoView({ video, subject, note: row.note, evidence: row.evidence, coverage: video.coverage })
    const section = view.note.sections?.[index]
    if (!section) throw new Error('知识点序号不存在')
    const outDir = join(this.config.dataDir, 'exports', sha1(videoId))
    ensureDir(outDir)
    const outPath = join(outDir, `section-${index}.docx`)
    renderDocx({
      python: this.python, scriptPath: this.scriptPath,
      data: { kind: 'section', title: section.title, subject: { name: subject.name }, video: view.video, section, index, total: view.note.sections.length, coverage: video.coverage, verification: row.note.verification || null },
      outPath, expectedOldHash: existingHash(outPath), backupDir: null,
    })
    return { buffer: readFileSync(outPath), filename: safeName(`${subject.name}-${section.title}`, '知识点笔记', 90) + '.docx', title: section.title }
  }

  /** 手动删除知识库中的一份笔记：清掉本地记录/文档/快照/备份并重算手册与总览。 */
  async deleteNote(videoId) {
    if (this.service.busy) throw new Error('当前有课程正在整理，请稍后再删除')
    const video = this.store.getVideo(videoId)
    const note = this.store.getNote(videoId)
    if (!video || !note) throw new Error('这份笔记已经不存在')
    const subject = this.store.getSubject(video.subjectId)
    if (!subject) throw new Error('找不到这份笔记所属的学科')
    const subjectId = subject.id
    const before = this.store.notesForSubject(subjectId)
    const remaining = before.filter((n) => n.videoId !== videoId)
    const videoDoc = this.store.getDocument(`video:${videoId}`)
    const handbookDoc = this.store.getDocument(`handbook:${subjectId}`)
    const overviewDoc = this.store.getDocument('overview')
    const t = now()
    this.store.transaction(() => {
      this.store.db.prepare("UPDATE signals SET status='deleted', updated_at=? WHERE video_id=?").run(t, videoId)
      for (const table of ['notes', 'sessions', 'memories', 'jobs']) this.store.db.prepare(`DELETE FROM ${table} WHERE video_id=?`).run(videoId)
      this.store.db.prepare('DELETE FROM documents WHERE video_id=?').run(videoId)
      if (remaining.length === 0) {
        this.store.db.prepare('DELETE FROM documents WHERE key=?').run(`handbook:${subjectId}`)
        this.store.db.prepare('DELETE FROM subjects WHERE id=?').run(subjectId)
      }
      this.store.db.prepare('DELETE FROM videos WHERE id=?').run(videoId)
    })
    const warnings = []
    const safeRemoveFile = (file) => {
      if (!file || !within(this.config.libraryDir, file)) return
      try { rmSync(file, { force: true }) } catch { warnings.push(`无法删除文件：${file}`) }
    }
    safeRemoveFile(videoDoc?.path)
    if (remaining.length === 0) safeRemoveFile(handbookDoc?.path)
    for (const dir of [
      join(this.config.dataDir, 'backups', `video-${sha1(videoId).slice(0, 16)}`),
      join(this.config.dataDir, 'backups', `subject-${subjectId}`),
      join(this.config.dataDir, 'exports', sha1(videoId)),
    ]) {
      try { rmSync(dir, { recursive: true, force: true }) } catch { warnings.push(`无法清理临时文件：${dir}`) }
    }
    try { rmSync(join(this.config.dataDir, 'snapshots', `${sha1(videoId)}.json`), { force: true }) } catch { warnings.push('无法删除证据快照') }
    if (remaining.length > 0) {
      const currentSubject = this.store.getSubject(subjectId)
      const hb = buildHandbookView({ subject: currentSubject, notes: remaining })
      const outPath = handbookDoc?.path || this.service._paths(video, currentSubject).handbook
      const out = renderDocx({ python: this.python, scriptPath: this.scriptPath, data: hb, outPath, expectedOldHash: handbookDoc?.sha256 ?? null, backupDir: join(this.config.dataDir, 'backups', `subject-${subjectId}`) })
      this.store.saveDocument({ key: `handbook:${subjectId}`, subjectId, kind: 'handbook', path: out.path, sha256: out.sha256 })
    } else if (handbookDoc?.path) {
      try { rmdirSync(dirname(handbookDoc.path)) } catch { /* 用户可能往目录里放了别的东西，不递归删除 */ }
    }
    const subjects = this.store.listSubjects()
    const videosBySubject = new Map(subjects.map((s) => [s.id, this.store.notesForSubject(s.id).map((n) => n.video)]))
    const overview = buildOverviewView({ subjects, videosBySubject })
    const ov = renderDocx({ python: this.python, scriptPath: this.scriptPath, data: overview, outPath: overviewDoc?.path || join(this.config.libraryDir, '课程总览.docx'), expectedOldHash: overviewDoc?.sha256 ?? null, backupDir: join(this.config.dataDir, 'backups', 'overview') })
    this.store.saveDocument({ key: 'overview', kind: 'overview', path: ov.path, sha256: ov.sha256 })
    if (this.progress?.videoId === videoId) this.progress = null
    if (this.kb) { try { this.kb.removeNote(videoId) } catch (error) { this.log(`kb remove after delete failed: ${errorText(error)}`) } }
    if (this.graph || existsSync(this._graphFile())) {
      try {
        const graph = this._graph()
        if (graph) {
          graph.removeNote(videoId)
          this.graphInfo = { ...(this.graphInfo || {}), ...graph.stats(), needsUpdate: this.graphInfo?.needsUpdate ?? null }
        }
      } catch (error) { this.log(`graph remove after delete failed: ${errorText(error)}`) }
    }
    if (this.study || existsSync(join(this.config.dataDir, 'study.sqlite'))) {
      try {
        const study = this._study()
        if (study) {
          study.reconcile(this.store, now())
          this.studyInfo = study.status(this.store, now())
        }
      } catch (error) { this.log(`study reconcile after delete failed: ${errorText(error)}`) }
    }
    this.log(`deleted note ${videoId} (${video.title})`)
    this.changed()
    return { ok: true, message: `已删除《${video.title}》的笔记，并更新了学科手册和课程总览${warnings.length ? '；部分临时文件未能清理' : ''}`, warnings }
  }

  /**
   * 用已保存的讲解证据重新生成当前笔记（不重新抓取/转写，不新建学科）。
   * 用于调整总结规则后更新同一视频，Word/学科手册原地更新并保留备份。
   */
  async reanalyze(videoId) {
    if (!this.analyzer) throw new Error('请先配置模型,再重新总结')
    if (this.service.busy) throw new Error('当前有课程正在整理，请稍后再试')
    let video = this.store.getVideo(videoId)
    let noteRow = this.store.getNote(videoId)
    let subject = video ? this.store.getSubject(video.subjectId) : null
    if (!video || !noteRow || !subject) throw new Error('没有可重新总结的已生成笔记')
    const previousJob = this.store.getJob(videoId)
    let snapshot = readJson(join(this.config.dataDir, 'snapshots', `${sha1(videoId)}.json`))
    if (!snapshot) throw new Error('找不到这节课程的讲解证据快照')
    this.service.busy = true
    this.service.activeVideoId = videoId
    this.service.beginLiveDraft({ videoId, title: video.title, subject: subject.name })
    // 重新整理也必须进入 processing 状态，页面才会切换到实时草稿视图并展示修订过程。
    this.store.updateJob(videoId, { state: 'processing', error: null })
    const initialEvidence = buildEvidence(snapshot)
    const initialCoverage = coverageReport(snapshot, initialEvidence)
    this.progress = { videoId, title: video.title, subject: subject.name, stage: 'summarizing', message: '正在逐段实时整理，完整讲解结束后修订终版', startedAt: now(), at: now(), counts: { description: Boolean(snapshot.desc), transcript: snapshot.subtitles?.length || 0, frames: initialEvidence.filter((e) => e.kind === 'frame').length, danmaku: snapshot.danmaku?.length || 0, comments: snapshot.comments?.length || 0 }, transcriptSource: initialCoverage.transcriptSource, frameStatus: initialCoverage.frameStatus, frameRange: initialCoverage.frameRange, frameReason: initialCoverage.frameReason }
    this.changed()
    try {
      // 以前的转写可能因网络抖动失败并留下了“仅简介”的笔记。用户重新整理时，
      // 如果旧快照没有讲解正文，就重新取资料并从音频补齐，而不是又整理同一份简介。
      let snapshotDirty = false
      let preDraftText = ''
      if (!snapshot.subtitles?.length && this.service.transcriber) {
        snapshot = await this.service._captureSnapshot(video)
        if (String(snapshot.cid) !== String(video.cid)) throw new Error(`分 P 标识不一致（${video.cid} → ${snapshot.cid}），已停止以免更新错课`)
        preDraftText = this.service.takeIncrementalDraft()
        this.service._asrLiveVideoId = null
        snapshotDirty = true
      }
      // 旧快照没有画面证据，或上次画面提取失败/依赖缺失时，重新整理顺便补齐画面文字。
      const visionNeedsRetry = !snapshot.vision || ['failed', 'unavailable', 'disabled'].includes(snapshot.vision.status)
      if (this.service.frameCapture && this.service.visionEnabled !== false && this.service.visionMode !== 'off' && visionNeedsRetry) {
        this.progress = { ...this.progress, stage: 'frames', message: '正在补充视频画面文字证据', at: now() }
        this.changed()
        await this.service._captureVision(video, snapshot)
        snapshotDirty = true
      }
      if (snapshotDirty) await this.service._saveSnapshot(videoId, snapshot)
      const evidence = buildEvidence(snapshot)
      const coverage = coverageReport(snapshot, evidence)
      if (snapshotDirty) {
        this.progress = {
          ...this.progress,
          stage: 'summarizing', message: '资料已补齐，正在逐段实时整理', at: now(),
          counts: { description: Boolean(snapshot.desc), transcript: snapshot.subtitles?.length || 0, frames: evidence.filter((e) => e.kind === 'frame').length, danmaku: snapshot.danmaku?.length || 0, comments: snapshot.comments?.length || 0 },
          transcriptSource: snapshot.transcriptOrigin || 'subtitle',
          frameStatus: coverage.frameStatus, frameRange: coverage.frameRange, frameReason: coverage.frameReason,
        }
        this.changed()
      }
      this.progress = { ...this.progress, stage: 'summarizing', message: '正在逐段实时整理，完整讲解结束后修订终版', at: now() }
      this.changed()
      const analysis = await this.analyzer.analyze({
        video, snapshot, evidence, coverage, existingSubjects: this.store.listSubjects(),
        classification: { isCourse: true, subjectMode: 'existing', subjectId: subject.id, newSubjectName: '', keywords: noteRow.note.keywords || [], reason: '重新总结', subjectLabel: subject.name },
        preDraftText,
        onLive: (event) => this.service.applyLiveEvent(event),
      })
      let note = analysis.note
      note.finalVersion = true
      note.revisedFromDraft = Boolean(this.service.liveDraft?.parts?.some((part) => part.text))
      note.evidenceIds = evidence.map((e) => e.id)
      note.coverageNote = analysis.coverage.note
      this.progress = { ...this.progress, stage: 'verifying', message: '正在逐条核验知识结论与证据', at: now() }
      this.changed()
      note = await this.service._verifyNote({ video, note, evidence, snapshot })
      const nowMs = now()
      this.store.saveNote({ videoId, subjectId: subject.id, note, evidence })
      video = this.store.updateVideo(videoId, { coverage: analysis.coverage, status: 'rendered', error: null, updatedAt: nowMs })
      const docs = await this.service._saveDocs(video, subject, note, evidence, analysis.coverage)
      this.store.updateVideo(videoId, { status: 'delivered', updatedAt: now() })
      this.store.updateJob(videoId, { state: 'done', error: null })
      this.progress = { ...this.progress, stage: 'completed', message: '已按视频原本的讲解顺序重新总结', noteReady: true, at: now() }
      this.service.applyLiveEvent({ type: 'revised', videoId })
      this.log(`reanalyzed ${videoId}`)
      return { ok: true, videoId, message: '已重新总结并更新 Word 与学习手册', docs }
    } catch (error) {
      this.progress = { ...this.progress, stage: 'error', message: errorText(error), error: errorText(error), at: now() }
      this.service.failLiveDraft(videoId, errorText(error))
      // 重新整理失败时保留原笔记，并把任务状态恢复为整理前的终版，避免页面一直卡在“正在总结”。
      if (previousJob) this.store.updateJob(videoId, { state: previousJob.state, attempts: previousJob.attempts, nextAt: previousJob.nextAt, error: previousJob.error || null })
      this.log(`reanalyze failed ${videoId}: ${errorText(error)}`)
      throw error
    } finally {
      this.service.busy = false
      this.service.activeVideoId = null
      this.changed()
    }
  }

  _document(key) {
    const doc = this.store.getDocument(key)
    if (!doc) return null
    if (!within(this.config.libraryDir, doc.path) || !existsSync(doc.path)) return null
    return doc
  }

  _contentTypeFor(file) {
    if (file.endsWith('.docx')) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    return MIME[extname(file).toLowerCase()] || 'application/octet-stream'
  }

  async _api(req, res, url) {
    const { pathname } = url
    if (req.method === 'GET' && pathname === '/api/health') return sendJson(res, 200, { ok: true, app: 'coursetrace', version: '0.9.1', pid: process.pid })
    if (req.method === 'GET' && pathname === '/api/state') return sendJson(res, 200, this.state())
    if (req.method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' })
      res.write('retry: 2000\n\n')
      this.clients.add(res)
      // 笔记本休眠、浏览器后台节流或中间网络失效时，TCP 连接可能很久都不报错。
      // 命名心跳让页面能判断“还活着”，keepalive 让失效连接尽快暴露；页面另有
      // HTTP 状态补拉作为最后一道保险。
      try {
        res.socket?.setKeepAlive(true, 5000)
        res.socket?.setNoDelay(true)
        res.write(`event: state\ndata: ${JSON.stringify(this.state())}\n\n`)
      } catch { /* close handler will clean up */ }
      const heartbeat = setInterval(() => {
        if (res.destroyed || res.writableEnded) return
        try { res.write(`event: heartbeat\ndata: ${JSON.stringify({ at: Date.now(), revision: this.stateRevision })}\n\n`) } catch { /* close handler will clean up */ }
      }, 5000)
      if (typeof heartbeat.unref === 'function') heartbeat.unref()
      let cleaned = false
      const cleanup = () => {
        if (cleaned) return
        cleaned = true
        clearInterval(heartbeat)
        this.clients.delete(res)
        // 浏览器关闭页面或连接被替换后，只移除监听不够：这侧响应仍保持打开，
        // 大量连接会停在 CLOSE_WAIT 并拖慢服务。明确释放响应/socket。
        if (!res.destroyed) { try { res.destroy() } catch { /* ignore */ } }
      }
      req.on('close', cleanup); req.on('aborted', cleanup)
      res.on('close', cleanup); res.on('error', cleanup)
      return
    }
    if (req.method === 'GET' && pathname === '/api/kb/status') {
      return sendJson(res, 200, this.kbStatus())
    }
    if (req.method === 'GET' && pathname === '/api/study/status') {
      return sendJson(res, 200, this.studyStatus())
    }
    if (req.method === 'GET' && pathname === '/api/study/due') {
      const study = this._study()
      if (!study) return sendJson(res, 200, { ok: false, error: this.studyError || '复习数据库不可用', cards: [], study: this._studyState() })
      try {
        const status = this._studyStatusData()
        const cards = study.dueQueue(this.store, { now: status.now, limit: 100 })
        return sendJson(res, 200, { ok: true, cards, status, study: { ...this._studyState(), ...status, generate: this._studyGenerateState() } })
      } catch (error) {
        return sendJson(res, 200, { ok: false, error: errorText(error), cards: [], study: this._studyState() })
      }
    }
    if (req.method === 'GET' && pathname === '/api/study/cards') {
      const study = this._study()
      if (!study) return sendJson(res, 200, { ok: false, error: this.studyError || '复习数据库不可用', cards: [] })
      try {
        const filter = String(url.searchParams.get('filter') || 'all')
        const cards = study.listCards(this.store, { filter, limit: Number(url.searchParams.get('limit')) || 200 })
        return sendJson(res, 200, { ok: true, cards, study: { ...this._studyState(), ...(this.studyInfo || {}), generate: this._studyGenerateState() } })
      } catch (error) {
        return sendJson(res, 200, { ok: false, error: errorText(error), cards: [] })
      }
    }
    if (req.method === 'GET' && pathname.startsWith('/api/study/cards/')) {
      const study = this._study()
      if (!study) return sendJson(res, 404, { ok: false, error: this.studyError || '复习数据库不可用' })
      const id = decodeURIComponent(pathname.slice('/api/study/cards/'.length))
      if (!id || id.includes('/')) return sendJson(res, 404, { ok: false, error: '复习卡片不存在' })
      try {
        const card = study.getCardForStore(this.store, id, { includeAnswer: true })
        return card ? sendJson(res, 200, { ok: true, card }) : sendJson(res, 404, { ok: false, error: '复习卡片不存在' })
      } catch (error) {
        return sendJson(res, 400, { ok: false, error: errorText(error) })
      }
    }
    if (req.method === 'GET' && pathname === '/api/graph/status') {
      return sendJson(res, 200, this.graphStatus())
    }
    if (req.method === 'GET' && pathname === '/api/graph/overview') {
      const graph = this._graph()
      if (!graph) return sendJson(res, 200, { ok: false, error: this.graphError || '本地知识图谱存储不可用', nodes: [], edges: [], stats: this._graphState(), status: this._graphState() })
      try {
        const query = String(url.searchParams.get('q') || '').slice(0, 100)
        const subject = String(url.searchParams.get('subject') || '').trim().slice(0, 80)
        const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 60, 160))
        const data = graph.overview({ query, limit, subject })
        this.graphInfo = { ...(this.graphInfo || {}), ...data.stats, needsUpdate: this.graphInfo?.needsUpdate ?? null }
        return sendJson(res, 200, { ok: true, ...data, stats: { ...this._graphState(), ...data.stats }, status: this._graphState() })
      } catch (error) {
        return sendJson(res, 200, { ok: false, error: errorText(error), nodes: [], edges: [], stats: this._graphState(), status: this._graphState() })
      }
    }
    if (req.method === 'GET' && pathname === '/api/graph/search') {
      const graph = this._graph()
      if (!graph) return sendJson(res, 200, { ok: false, error: this.graphError || '本地知识图谱存储不可用', results: [] })
      try {
        return sendJson(res, 200, { ok: true, results: graph.searchConcepts(String(url.searchParams.get('q') || '').slice(0, 100), 20) })
      } catch (error) {
        return sendJson(res, 200, { ok: false, error: errorText(error), results: [] })
      }
    }
    if (req.method === 'GET' && pathname.startsWith('/api/graph/concepts/')) {
      const graph = this._graph()
      if (!graph) return sendJson(res, 200, { ok: false, error: this.graphError || '本地知识图谱存储不可用', concept: null })
      const id = decodeURIComponent(pathname.slice('/api/graph/concepts/'.length))
      const concept = graph.getConcept(id)
      return concept ? sendJson(res, 200, { ok: true, concept }) : sendJson(res, 404, { ok: false, error: '概念不存在', concept: null })
    }
    if (req.method === 'GET' && pathname.startsWith('/api/notes/')) {
      const sectionMatch = pathname.match(/^\/api\/notes\/([^/]+)\/sections\/(\d+)\/download$/)
      if (sectionMatch) {
        try {
          const result = this.sectionDocument(decodeURIComponent(sectionMatch[1]), Number(sectionMatch[2]))
          res.writeHead(200, {
            'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            'Content-Length': result.buffer.length, 'Cache-Control': 'no-store',
            'Content-Disposition': `attachment; filename="CourseTrace-knowledge-point.docx"; filename*=UTF-8''${encodeURIComponent(result.filename)}`,
          })
          res.end(result.buffer)
        } catch (error) {
          sendJson(res, 404, { ok: false, error: errorText(error) })
        }
        return
      }
      const id = decodeURIComponent(pathname.slice('/api/notes/'.length))
      const note = this.note(id)
      return note ? sendJson(res, 200, note) : sendJson(res, 404, { ok: false, error: '没有这条笔记' })
    }
    if (req.method === 'GET' && pathname.startsWith('/api/documents/')) {
      const key = decodeURIComponent(pathname.slice('/api/documents/'.length))
      const doc = this._document(key)
      if (!doc) return sendJson(res, 404, { ok: false, error: '文档不存在' })
      const body = readFileSync(doc.path)
      const filename = basename(doc.path)
      res.writeHead(200, {
        'Content-Type': this._contentTypeFor(doc.path), 'Content-Length': body.length, 'Cache-Control': 'no-store',
        'Content-Disposition': `attachment; filename="CourseTrace.docx"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      })
      res.end(body)
      return
    }
    if (req.method === 'POST' || req.method === 'PATCH' || req.method === 'PUT' || req.method === 'DELETE') {
      // 修改接口要求 JSON + 自定义头；跨站页面不能靠简单表单或读取响应来调用它们。
      if (req.headers['x-coursetrace'] !== '1' || !String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
        return sendJson(res, 403, { ok: false, error: '请求来源未通过本地应用校验' })
      }
      if (this.stopping) return sendJson(res, 503, { ok: false, error: '服务正在退出' })
      let body
      try { body = await readBody(req) } catch (error) { return sendJson(res, 400, { ok: false, error: errorText(error) }) }
      try {
        if (req.method === 'PATCH' && pathname === '/api/settings') {
          const before = this.settings.get()
          if (body.vision === true && this.config.vision === 'off') throw new Error('配置中已关闭画面理解（vision: off），请先修改配置后再启用')
          if (body.verification === true && this.config.verification === 'off') throw new Error('配置中已关闭证据核验（verification: off），请先修改配置后再启用')
          const next = this.settings.patch(body)
          if (next.pollIntervalMs !== before.pollIntervalMs) this.observer.setIntervalMs(next.pollIntervalMs)
          if (next.stablePolls !== before.stablePolls) {
            this.observer.setStablePolls(next.stablePolls)
            this.config.stablePolls = next.stablePolls
          }
          if (next.enabled !== before.enabled) this.observer.syncEnabled()
          if (next.vision !== before.vision) {
            this.service.visionEnabled = next.vision
            this.log(`vision setting updated enabled=${next.vision}`)
          }
          if (next.verification !== before.verification) {
            this.service.verificationEnabled = next.verification
            this.log(`verification setting updated enabled=${next.verification}`)
          }
          this.log(`settings updated intervalMs=${next.pollIntervalMs} stablePolls=${next.stablePolls} enabled=${next.enabled} vision=${next.vision} verification=${next.verification}`)
          this.changed()
          return sendJson(res, 200, this.state())
        }
        if (req.method === 'GET' && pathname === '/api/local-vlm') {
          return sendJson(res, 200, { ok: true, localVlm: this._localVlmState() })
        }
        if (req.method === 'PUT' && pathname === '/api/local-vlm') {
          const saved = this.localVlm.save(body)
          this.vlmLast = null
          this.log(`local vlm settings updated enabled=${saved.enabled} local=${saved.local} model=${saved.model ? 'set' : 'empty'}`)
          this.changed()
          return sendJson(res, 200, this.state())
        }
        if (req.method === 'POST' && pathname === '/api/local-vlm/test') {
          const current = this.localVlm.get()
          const baseUrl = normalizeLocalVlmBaseUrl(body.baseUrl !== undefined ? body.baseUrl : current.baseUrl)
          const model = String(body.model !== undefined ? body.model : current.model).trim().slice(0, 120)
          const timeoutMs = body.timeoutMs !== undefined ? Number(body.timeoutMs) : Math.min(current.timeoutMs, 30000)
          if (!model) throw new Error('请填写本地 VLM 模型名')
          if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 300000) throw new Error('单帧超时必须是 1000 到 300000 之间的整数（毫秒）')
          try {
            await testLocalVlm({ baseUrl, model, timeoutMs })
            this.vlmLast = { videoId: '', status: 'ok', reason: '', warning: '', count: 0, model, at: now(), test: true }
            this.log('local vlm test ok')
            this.changed()
            return sendJson(res, 200, { ok: true, message: '本地 VLM 连接成功', localVlm: this._localVlmState() })
          } catch (error) {
            this.vlmLast = { videoId: '', status: 'unavailable', reason: errorText(error), warning: '', count: 0, model, at: now(), test: true }
            this.log(`local vlm test failed: ${errorText(error)}`)
            this.changed()
            throw error
          }
        }
        if (req.method === 'POST' && pathname === '/api/kb/rebuild') {
          return sendJson(res, 200, await this.kbRebuild())
        }
        if (req.method === 'PATCH' && pathname === '/api/study/settings') {
          const study = this._study()
          if (!study) throw new Error(this.studyError || '复习数据库不可用')
          const settings = study.setSettings(body || {})
          const status = this._studyStatusData()
          this.log(`study settings updated newPerDay=${settings.newPerDay} reviewsPerDay=${settings.reviewsPerDay}`)
          this.changed()
          return sendJson(res, 200, { ok: true, settings, study: { ...this._studyState(), ...status, generate: this._studyGenerateState() } })
        }
        if (req.method === 'POST' && pathname === '/api/study/cards/generate') {
          const mode = String(body.mode || 'local').trim().toLowerCase()
          if (!['local', 'ai'].includes(mode)) throw new Error('生成模式只能是 local 或 ai')
          const videoId = body.videoId ? String(body.videoId).slice(0, 200) : null
          const result = this.startStudyGenerate({ mode, videoId })
          if (!result.ok) {
            if (result.status === 'busy') return sendJson(res, 409, result)
            throw new Error(result.error || '无法生成复习卡片')
          }
          return sendJson(res, 200, result)
        }
        if (req.method === 'POST' && pathname === '/api/study/review') {
          const study = this._study()
          if (!study) throw new Error(this.studyError || '复习数据库不可用')
          const result = study.submitReview(this.store, { cardId: String(body.cardId || ''), rating: body.rating, now: Date.now() })
          const status = this._studyStatusData()
          this.log(`study review card=${result.card.id} rating=${result.reviewLog.rating} due=${result.card.due}`)
          this.changed()
          return sendJson(res, 200, {
            ok: true, card: result.card, reviewLog: result.reviewLog, status,
            study: { ...this._studyState(), ...status, generate: this._studyGenerateState() },
          })
        }
        const studyCardAction = pathname.match(/^\/api\/study\/cards\/([^/]+)\/(pause)$/)
        if (req.method === 'POST' && studyCardAction) {
          const study = this._study()
          if (!study) throw new Error(this.studyError || '复习数据库不可用')
          const id = decodeURIComponent(studyCardAction[1])
          if (body.paused !== undefined && typeof body.paused !== 'boolean') throw new Error('paused 必须是布尔值')
          const card = study.pauseCard(this.store, id, body.paused !== false, Date.now())
          const status = this._studyStatusData()
          this.changed()
          return sendJson(res, 200, { ok: true, card, study: { ...this._studyState(), ...status, generate: this._studyGenerateState() } })
        }
        if (req.method === 'DELETE' && pathname.startsWith('/api/study/cards/')) {
          const study = this._study()
          if (!study) throw new Error(this.studyError || '复习数据库不可用')
          const id = decodeURIComponent(pathname.slice('/api/study/cards/'.length))
          if (!id || id.includes('/')) throw new Error('复习卡片不存在')
          const result = study.deleteCard(this.store, id, Date.now())
          const status = this._studyStatusData()
          this.log(`study card deleted id=${id}`)
          this.changed()
          return sendJson(res, 200, { ok: true, ...result, study: { ...this._studyState(), ...status, generate: this._studyGenerateState() } })
        }
        if (req.method === 'POST' && pathname === '/api/graph/build') {
          const result = this.startGraphBuild({ force: body.force === true })
          return sendJson(res, result.ok ? 200 : 409, result)
        }
        if (req.method === 'POST' && pathname === '/api/graph/ignore') {
          const graph = this._graph()
          if (!graph) throw new Error(this.graphError || '本地知识图谱存储不可用')
          const kind = String(body.kind || '').trim()
          const key = String(body.key ?? body.id ?? '').trim()
          const ignored = body.ignored !== false
          const result = graph.ignore({ kind, key, ignored })
          this.graphInfo = { ...(this.graphInfo || {}), ...graph.stats(), needsUpdate: this.graphInfo?.needsUpdate ?? null }
          this.log(`graph ignore updated kind=${result.kind} ignored=${result.ignored}`)
          this.changed()
          return sendJson(res, 200, { ok: true, ...result, graph: this._graphState() })
        }
        if (req.method === 'POST' && pathname === '/api/ask') {
          const question = String(body.question ?? '').trim()
          if (question.length < 2) return sendJson(res, 400, { ok: false, status: 'invalid', error: '请输入至少 2 个字的问题' })
          if (question.length > 500) return sendJson(res, 400, { ok: false, status: 'invalid', error: '问题过长（最多 500 字）' })
          const history = Array.isArray(body.history) ? body.history.slice(-3).map((t) => ({
            question: String(t?.question ?? '').slice(0, 500),
            answer: String(t?.answer ?? '').slice(0, 1200),
          })).filter((t) => t.question) : []
          const result = await this.ask(question, history)
          return sendJson(res, 200, result)
        }
        if (req.method === 'POST' && pathname === '/api/poll') {
          const result = await this.observer.runOnce('manual')
          this.changed()
          return sendJson(res, result.status === 'paused' ? 409 : 200, result)
        }
        if (req.method === 'POST' && pathname === '/api/scan') {
          if (!body.url && !body.title) throw new Error('请提供视频 URL 或标题')
          const result = await this.service.acceptSignal({ url: body.url, title: body.title, source: 'manual' })
          this.log(`manual scan result=${result.status} videoId=${result.videoId || ''}`)
          this.changed()
          const messages = {
            queued: `已加入队列：${result.videoId}`,
            duplicate: '这个视频已经观察或处理过，按去重规则保持静默。',
            ignored: `未接受该候选：${result.reason || '不是新的课程视频'}`,
            failed: `暂时无法接受：${result.reason || '请稍后重试'}`,
          }
          return sendJson(res, 200, { ...result, message: messages[result.status] || result.status })
        }
        if (req.method === 'POST' && pathname === '/api/provider/test') {
          const cur = this.provider.get()
          const candidate = { ...cur, baseUrl: body.baseUrl ? String(body.baseUrl).trim().replace(/\/+$/, '') : cur.baseUrl, model: body.model ? String(body.model).trim() : cur.model, timeoutMs: 30000 }
          if (!candidate.baseUrl || !candidate.model) throw new Error('请填写接口地址和模型名')
          const key = String(body.apiKey || '').trim() || this.provider.key()
          await testProvider(candidate, key)
          return sendJson(res, 200, { ok: true, message: '连接成功，模型可以使用' })
        }
        if (req.method === 'PUT' && pathname === '/api/provider') {
          const pub = this.provider.save(body)
          this._configureAnalyzer()
          this.service.analyzer = this.analyzer
          this.log(`model provider updated configured=${Boolean(this.analyzer)} model=${pub.model}`)
          this.changed()
          return sendJson(res, 200, { ok: true, provider: { ...pub, ready: Boolean(this.analyzer) }, message: this.analyzer ? '模型配置已保存，等待中的任务会继续' : '配置已保存；还需要 API Key 才能总结' })
        }
        if (req.method === 'POST' && pathname === '/api/retry') {
          const result = this.service.retry(String(body.videoId || ''))
          if (result.ok) {
            this.workerTick().catch(() => {})
            this.changed()
          }
          return sendJson(res, result.ok ? 200 : 409, result)
        }
        if (req.method === 'POST' && pathname === '/api/reanalyze') {
          const result = await this.reanalyze(String(body.videoId || ''))
          return sendJson(res, 200, result)
        }
        if (req.method === 'DELETE' && pathname.startsWith('/api/notes/')) {
          const result = await this.deleteNote(decodeURIComponent(pathname.slice('/api/notes/'.length)))
          return sendJson(res, 200, result)
        }
        if (req.method === 'POST' && pathname === '/api/shutdown') {
          sendJson(res, 202, { ok: true, message: '服务正在完成当前工作后退出' })
          setTimeout(() => { this.stop().catch(() => process.exit(1)) }, 30).unref?.()
          return
        }
        return sendJson(res, 404, { ok: false, error: '接口不存在' })
      } catch (error) {
        return sendJson(res, 400, { ok: false, error: errorText(error) })
      }
    }
    return sendJson(res, 405, { ok: false, error: '不支持该请求方法' })
  }

  async _serveStatic(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, 'Method Not Allowed')
    let pathname = decodeURIComponent(url.pathname)
    if (pathname === '/') pathname = '/index.html'
    const file = resolve(PUBLIC, '.' + pathname)
    if (!within(PUBLIC, file) || !existsSync(file) || !statSync(file).isFile()) return sendText(res, 404, 'Not found')
    const body = readFileSync(file)
    res.writeHead(200, { 'Content-Type': MIME[extname(file).toLowerCase()] || 'application/octet-stream', 'Content-Length': body.length, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'" })
    res.end(req.method === 'HEAD' ? undefined : body)
  }

  async _handle(req, res) {
    let url
    try { url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`) } catch { return sendText(res, 400, 'Bad Request') }
    if (url.pathname.startsWith('/api/')) return this._api(req, res, url).catch((error) => {
      this.log(`api error: ${errorText(error)}`)
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: '本地服务处理失败' })
      else try { res.end() } catch { /* ignore */ }
    })
    return this._serveStatic(req, res, url).catch(() => { if (!res.headersSent) sendText(res, 500, 'Internal Server Error') })
  }

  async workerTick() {
    if (this.stopping || this.store.paused || !this.analyzer || this.service.busy) return
    await this.service.tick()
    this.changed()
  }

  async start() {
    this.startedAt = now()
    const server = createServer((req, res) => { this._handle(req, res).catch((error) => { this.log(`http error: ${errorText(error)}`); try { res.destroy() } catch { /* ignore */ } }) })
    this.server = server
    for (let offset = 0; offset < 25; offset++) {
      const port = this.config.appPort + offset
      try {
        await new Promise((resolveListen, rejectListen) => {
          const onError = (error) => { server.off('listening', onListen); rejectListen(error) }
          const onListen = () => { server.off('error', onError); resolveListen() }
          server.once('error', onError); server.once('listening', onListen); server.listen(port, '127.0.0.1')
        })
        this.port = port
        break
      } catch (error) {
        if (error.code !== 'EADDRINUSE') throw error
      }
    }
    if (!this.port) throw new Error('没有可用的本地端口')
    writeFileSync(this.runtimeFile, JSON.stringify({ pid: process.pid, port: this.port, url: `http://127.0.0.1:${this.port}`, startedAt: this.startedAt, version: '0.9.1' }, null, 2), 'utf8')
    if (this.config.observationEnabled) this.observer.start()
    this.workerTimer = setInterval(() => { this.workerTick().catch((error) => this.log(`worker: ${errorText(error)}`)) }, 700)
    if (typeof this.workerTimer.unref === 'function') this.workerTimer.unref()
    // 慢速让直接写入数据库的 DSH 会话交付状态也能出现在页面上；同时补齐
    // 因系统休眠、事件循环停顿或定时器意外丢失而没有排上的轮询。
    this.refreshTimer = setInterval(() => {
      try { this.observer.ensureAlive() } catch (error) { this.log(`observer watchdog: ${errorText(error)}`) }
      this.changed()
    }, 2500)
    if (typeof this.refreshTimer.unref === 'function') this.refreshTimer.unref()
    this.log(`standalone started pid=${process.pid} port=${this.port} provider=${Boolean(this.analyzer)}`)
    this.changed()
    return { port: this.port, url: `http://127.0.0.1:${this.port}` }
  }

  async stop({ exit = false } = {}) {
    if (this.stopping) return
    this.stopping = true
    this.observer.stop()
    if (this.workerTimer) clearInterval(this.workerTimer)
    if (this.refreshTimer) clearInterval(this.refreshTimer)
    if (this.broadcastTimer) clearTimeout(this.broadcastTimer)
    for (const res of [...this.clients]) { try { res.end() } catch { /* ignore */ } }
    this.clients.clear()
    // 等当前 Word 安全生成；启动时服务本身会恢复未完成任务。
    // 给本地转写（脚本自身超时 45 分钟）和模型总结留足安全收尾时间。
    for (let i = 0; i < 7200 && (this.service.busy || this.observer.polling); i++) await new Promise((r) => setTimeout(r, 500))
    if (this.graphBuildPromise) {
      await Promise.race([this.graphBuildPromise.catch(() => {}), new Promise((r) => setTimeout(r, 3000))])
    }
    if (this.studyGeneratePromise) {
      await Promise.race([this.studyGeneratePromise.catch(() => {}), new Promise((r) => setTimeout(r, 3000))])
    }
    await new Promise((resolveClose) => { if (this.server) this.server.close(() => resolveClose()); else resolveClose() })
    try {
      const rt = readJson(this.runtimeFile)
      if (rt?.pid === process.pid) writeFileSync(this.runtimeFile, '', 'utf8')
    } catch { /* ignore */ }
    if (this.kb) { try { this.kb.close() } catch { /* ignore */ } this.kb = null }
    if (this.graph) { try { this.graph.close() } catch { /* ignore */ } this.graph = null }
    if (this.study) { try { this.study.close() } catch { /* ignore */ } this.study = null }
    this.store.close()
    this.log('standalone stopped')
    if (exit) process.exit(0)
  }
}
