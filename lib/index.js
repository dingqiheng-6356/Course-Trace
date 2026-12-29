import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveConfig } from './config.js'
import { TraceStore } from './db.js'
import { createDeliverer } from './delivery.js'
import { errorText } from './util.js'

export const name = 'coursetrace'
export const inject = ['tools']

function runtimeInfo(config) {
  try {
    const value = JSON.parse(readFileSync(join(config.dataDir, 'runtime.json'), 'utf8'))
    return value?.pid && value?.port ? value : null
  } catch { return null }
}

async function daemonCall(config, path, { method = 'GET', body } = {}) {
  const rt = runtimeInfo(config)
  if (!rt) throw new Error('CourseTrace 独立后台没有运行；请双击桌面 CourseTrace 快捷方式。')
  const response = await fetch(`http://127.0.0.1:${rt.port}${path}`, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json', 'X-CourseTrace': '1' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  })
  let data = {}
  try { data = await response.json() } catch { /* ignore */ }
  if (!response.ok) throw new Error(data.error || `本地控制台返回 HTTP ${response.status}`)
  return data
}

function formatStatus(state) {
  const lines = [
    `CourseTrace 独立控制台：${state.settings.enabled ? '自动识别开启' : '自动识别暂停'}`,
    `轮询间隔：${Math.round(state.settings.pollIntervalMs / 1000)} 秒；下一次：${state.observer.nextPollAt ? new Date(state.observer.nextPollAt).toLocaleTimeString('zh-CN', { hour12: false }) : '—'}`,
    `当前观察：${state.observer.current?.matched ? state.observer.current.title : '当前不是 B 站课程视频'}`,
    `学科 ${state.stats.subjects}，课程 ${state.stats.videos}，失败任务 ${state.stats.failed}`,
    `模型：${state.provider.ready ? '已连接 · ' + state.provider.model : '尚未配置'}`,
  ]
  if (state.progress?.message) lines.push(`当前阶段：${state.progress.message}`)
  return lines.join('\n')
}

function registerTool(ctx, config, definition) {
  return ctx.effect(() => ctx.tools.register({
    ...definition,
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean' }, message: { type: 'string' } }, required: ['ok', 'message'] },
      render: (_args, value) => [{ type: 'text', text: value.message || '' }],
    },
  }), `coursetrace: ${definition.name}`)
}

/**
 * DSH 侧只保留可选能力：把独立后台已生成、尚未交付的笔记送进新的学习会话。
 * 前台轮询、模型调用、转写和 Word 都由独立 CourseTrace 后台负责，避免双跑。
 */
export function apply(ctx, rawConfig = {}) {
  const config = resolveConfig(rawConfig)
  const store = new TraceStore(join(config.dataDir, 'coursetrace.db'))
  store.db.exec('PRAGMA busy_timeout = 5000')
  const logPath = join(config.dataDir, 'coursetrace.log')
  const log = (message) => {
    try { appendFileSync(logPath, `[${new Date().toISOString()}] [dsh-bridge] ${message}\n`, 'utf8') } catch { /* ignore */ }
  }
  const deliverer = createDeliverer({ ctx, store, config, log })
  let delivering = false
  const retryAfter = new Map()

  async function deliverPending() {
    if (delivering) return
    delivering = true
    try {
      const rows = store.db.prepare(`
        SELECT n.video_id FROM notes n
        LEFT JOIN sessions s ON s.video_id=n.video_id
        WHERE s.video_id IS NULL OR s.status NOT IN ('delivered')
        ORDER BY n.updated_at ASC LIMIT 6
      `).all()
      for (const row of rows) {
        const next = retryAfter.get(row.video_id) || 0
        if (Date.now() < next) continue
        const note = store.getNote(row.video_id)
        const video = store.getVideo(row.video_id)
        const subject = note ? store.getSubject(note.subjectId) : null
        const videoDoc = store.getDocument(`video:${row.video_id}`)
        const handbook = subject ? store.getDocument(`handbook:${subject.id}`) : null
        if (!note || !video || !subject || !videoDoc || !handbook || !existsSync(videoDoc.path) || !existsSync(handbook.path)) continue
        try {
          await deliverer({
            video, subject, note: note.note, evidence: note.evidence, coverage: video.coverage,
            docs: { video: videoDoc.path, handbook: handbook.path },
          })
          retryAfter.delete(row.video_id)
          log(`delivered note to DSH session for ${row.video_id}`)
        } catch (error) {
          retryAfter.set(row.video_id, Date.now() + 30000)
          log(`delivery deferred for ${row.video_id}: ${errorText(error)}`)
        }
      }
    } catch (error) {
      log(`delivery worker error: ${errorText(error)}`)
    } finally {
      delivering = false
    }
  }

  const timer = setInterval(() => { deliverPending().catch(() => {}) }, 3000)
  if (typeof timer.unref === 'function') timer.unref()
  setTimeout(() => { deliverPending().catch(() => {}) }, 1800).unref?.()
  ctx.effect(() => () => { clearInterval(timer); store.close() }, 'coursetrace: DSH delivery bridge')

  registerTool(ctx, config, {
    name: 'course_trace_status',
    description: '查看独立 CourseTrace 控制台的运行状态、模型连接和队列。',
    parameters: { type: 'object', properties: {} },
    async execute() {
      try { const state = await daemonCall(config, '/api/state'); return { ok: true, message: formatStatus(state) } }
      catch (error) { return { ok: false, message: errorText(error) } }
    },
  })
  registerTool(ctx, config, {
    name: 'course_trace_scan',
    description: '让独立 CourseTrace 后台立即检查一个 B 站视频 URL 或标题；重复视频保持静默。',
    parameters: { type: 'object', properties: { url: { type: 'string' }, title: { type: 'string' } } },
    async execute(args = {}) {
      try { const r = await daemonCall(config, '/api/scan', { method: 'POST', body: { url: args.url, title: args.title } }); return { ok: r.status === 'queued', ...r } }
      catch (error) { return { ok: false, message: errorText(error) } }
    },
  })
  registerTool(ctx, config, {
    name: 'course_trace_retry',
    description: '让独立后台重试一条失败任务，已有文档和会话会复用。',
    parameters: { type: 'object', properties: { videoId: { type: 'string' } }, required: ['videoId'] },
    async execute(args = {}) {
      try { return await daemonCall(config, '/api/retry', { method: 'POST', body: { videoId: args.videoId } }) }
      catch (error) { return { ok: false, message: errorText(error) } }
    },
  })
  registerTool(ctx, config, {
    name: 'course_trace_pause',
    description: '暂停独立控制台的自动轮询；当前 Word 会安全完成。',
    parameters: { type: 'object', properties: {} },
    async execute() {
      try { await daemonCall(config, '/api/settings', { method: 'PATCH', body: { enabled: false } }); return { ok: true, message: '已暂停自动识别。' } }
      catch (error) { return { ok: false, message: errorText(error) } }
    },
  })
  registerTool(ctx, config, {
    name: 'course_trace_resume',
    description: '恢复独立控制台的自动轮询。',
    parameters: { type: 'object', properties: {} },
    async execute() {
      try { await daemonCall(config, '/api/settings', { method: 'PATCH', body: { enabled: true } }); return { ok: true, message: '已恢复自动识别。' } }
      catch (error) { return { ok: false, message: errorText(error) } }
    },
  })

  log('DSH bridge ready (delivery only; polling belongs to standalone daemon)')
}
