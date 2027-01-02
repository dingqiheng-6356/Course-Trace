const META_KEY = 'localVlm'
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])

export const LOCAL_VLM_DEFAULTS = Object.freeze({
  enabled: false,
  baseUrl: 'http://127.0.0.1:11434/v1',
  model: '',
  timeoutMs: 60000,
  maxFrames: 6,
})

function stripBrackets(host) {
  return String(host || '').trim().replace(/^\[|\]$/g, '').toLowerCase()
}

/** 本地 VLM 只允许回环地址，避免把课程帧发到云端或局域网其他机器。 */
export function isLoopbackUrl(value) {
  try {
    const u = new URL(String(value || '').trim())
    if (!['http:', 'https:'].includes(u.protocol)) return false
    return LOOPBACK_HOSTS.has(stripBrackets(u.hostname))
  } catch {
    return false
  }
}

export function normalizeLocalVlmBaseUrl(value) {
  const s = String(value || '').trim().replace(/\/+$/, '')
  if (!s) throw new Error('本地 VLM 地址不能为空')
  let u
  try { u = new URL(s) } catch { throw new Error('本地 VLM 地址不是有效 URL') }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('本地 VLM 地址必须是 http 或 https')
  const host = stripBrackets(u.hostname)
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error('本地 VLM 只允许使用回环地址（127.0.0.1、localhost 或 ::1），不能填写云端或局域网地址')
  }
  if (u.username || u.password) throw new Error('本地 VLM 地址不应包含用户名或密码')
  return s
}

export function vlmChatEndpoint(baseUrl) {
  const base = normalizeLocalVlmBaseUrl(baseUrl)
  return /\/chat\/completions$/i.test(base) ? base : `${base}/chat/completions`
}

export class LocalVlmSettings {
  constructor(store, defaults = {}) {
    this.store = store
    this.defaults = { ...LOCAL_VLM_DEFAULTS, ...defaults }
  }

  get() {
    let saved = {}
    try { saved = JSON.parse(this.store.meta(META_KEY) || '{}') || {} } catch { saved = {} }
    const d = this.defaults
    return {
      enabled: typeof saved.enabled === 'boolean' ? saved.enabled : Boolean(d.enabled),
      baseUrl: typeof saved.baseUrl === 'string' ? saved.baseUrl : String(d.baseUrl || ''),
      model: typeof saved.model === 'string' ? saved.model : String(d.model || ''),
      timeoutMs: Number.isInteger(saved.timeoutMs) ? saved.timeoutMs : Number(d.timeoutMs),
      maxFrames: Number.isInteger(saved.maxFrames) ? saved.maxFrames : Number(d.maxFrames),
    }
  }

  publicView() {
    const cfg = this.get()
    const local = isLoopbackUrl(cfg.baseUrl)
    return {
      ...cfg,
      local,
      configured: Boolean(local && cfg.model.trim()),
    }
  }

  save(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('本地 VLM 配置必须是对象')
    const allowed = new Set(['enabled', 'baseUrl', 'model', 'timeoutMs', 'maxFrames'])
    for (const key of Object.keys(body)) if (!allowed.has(key)) throw new Error(`未知本地 VLM 设置项：${key}`)
    const old = this.get()
    const next = { ...old }
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') throw new Error('enabled 必须是布尔值')
      next.enabled = body.enabled
    }
    if (body.baseUrl !== undefined) next.baseUrl = normalizeLocalVlmBaseUrl(body.baseUrl)
    if (body.model !== undefined) {
      if (typeof body.model !== 'string') throw new Error('model 必须是字符串')
      next.model = body.model.trim().slice(0, 120)
    }
    if (body.timeoutMs !== undefined) {
      const n = Number(body.timeoutMs)
      if (!Number.isInteger(n) || n < 1000 || n > 300000) throw new Error('单帧超时必须是 1000 到 300000 之间的整数（毫秒）')
      next.timeoutMs = n
    }
    if (body.maxFrames !== undefined) {
      const n = Number(body.maxFrames)
      if (!Number.isInteger(n) || n < 1 || n > 12) throw new Error('画面解读帧数必须是 1 到 12 之间的整数')
      next.maxFrames = n
    }
    this.store.meta(META_KEY, JSON.stringify(next))
    return this.publicView()
  }

  /** 传给抓帧脚本的配置；含 preflightError 时由脚本拒绝调用且不发送任何帧。 */
  captureConfig() {
    const view = this.publicView()
    if (!view.enabled) {
      return { enabled: false, status: 'disabled', baseUrl: view.baseUrl, model: view.model, timeoutMs: view.timeoutMs, maxFrames: view.maxFrames, reason: '' }
    }
    if (!view.model.trim()) {
      return { enabled: true, status: 'unconfigured', baseUrl: view.baseUrl, model: view.model, timeoutMs: view.timeoutMs, maxFrames: view.maxFrames, reason: '未配置本地 VLM 模型名' }
    }
    try {
      const baseUrl = normalizeLocalVlmBaseUrl(view.baseUrl)
      return { enabled: true, status: 'configured', baseUrl, model: view.model.trim(), timeoutMs: view.timeoutMs, maxFrames: view.maxFrames, reason: '' }
    } catch (error) {
      return { enabled: true, status: 'unavailable', baseUrl: view.baseUrl, model: view.model, timeoutMs: view.timeoutMs, maxFrames: view.maxFrames, preflightError: error.message, reason: error.message }
    }
  }
}

export async function testLocalVlm({ baseUrl, model, timeoutMs = 15000, fetchImpl = globalThis.fetch } = {}) {
  const endpoint = vlmChatEndpoint(baseUrl)
  const name = String(model || '').trim()
  if (!name) throw new Error('请填写本地 VLM 模型名')
  const ac = new AbortController()
  const limit = Math.max(1000, Math.min(Number(timeoutMs) || 15000, 60000))
  const timer = setTimeout(() => ac.abort(new Error('本地 VLM 连接测试超时')), limit)
  try {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: name,
        messages: [{ role: 'user', content: '只回复 OK' }],
        max_tokens: 8,
        temperature: 0,
        stream: false,
      }),
      redirect: 'error',
      signal: ac.signal,
    })
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      throw new Error(`本地 VLM 返回 HTTP ${response.status}${text ? `：${String(text).replace(/\s+/g, ' ').slice(0, 120)}` : ''}`)
    }
    return { ok: true, message: '本地 VLM 连接成功' }
  } catch (error) {
    if (ac.signal.aborted) throw new Error('本地 VLM 连接测试超时')
    const message = error instanceof Error ? error.message : String(error)
    if (/fetch failed|ECONNREFUSED|connect/i.test(message)) throw new Error('无法连接本地 VLM，请确认本机服务已启动且地址正确')
    throw new Error(message)
  } finally {
    clearTimeout(timer)
  }
}
