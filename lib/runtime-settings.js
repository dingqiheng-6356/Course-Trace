const KEY = 'runtimeSettings'
const PROVIDER_KEY = 'modelProvider'

function intIn(value, min, max, name) {
  const n = Number(value)
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) throw new Error(`${name} 必须是 ${min} 到 ${max} 的整数`)
  return n
}

function validUrl(value) {
  const s = String(value || '').trim().replace(/\/+$/, '')
  if (!s) throw new Error('接口地址不能为空')
  let u
  try { u = new URL(s) } catch { throw new Error('接口地址不是有效 URL') }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('接口地址必须是 http 或 https')
  return s
}

export class RuntimeSettings {
  constructor(store, defaults) {
    this.store = store
    this.defaults = {
      pollIntervalMs: defaults.pollIntervalMs,
      stablePolls: defaults.stablePolls,
    }
    if (typeof defaults.vision === 'boolean') this.defaults.vision = defaults.vision
    if (typeof defaults.verification === 'boolean') this.defaults.verification = defaults.verification
  }

  get() {
    let saved = {}
    try { saved = JSON.parse(this.store.meta(KEY) || '{}') || {} } catch { saved = {} }
    const result = {
      enabled: !this.store.paused,
      pollIntervalMs: Number.isInteger(saved.pollIntervalMs) ? saved.pollIntervalMs : this.defaults.pollIntervalMs,
      stablePolls: Number.isInteger(saved.stablePolls) ? saved.stablePolls : this.defaults.stablePolls,
    }
    if (this.defaults.vision !== undefined) {
      result.vision = typeof saved.vision === 'boolean' ? saved.vision : this.defaults.vision
    }
    if (this.defaults.verification !== undefined) {
      result.verification = typeof saved.verification === 'boolean' ? saved.verification : this.defaults.verification
    }
    return result
  }

  patch(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('设置必须是对象')
    const allowed = new Set(['enabled', 'pollIntervalMs', 'stablePolls'])
    if (this.defaults.vision !== undefined) allowed.add('vision')
    if (this.defaults.verification !== undefined) allowed.add('verification')
    for (const key of Object.keys(body)) if (!allowed.has(key)) throw new Error(`未知设置项：${key}`)
    const next = this.get()
    if (body.pollIntervalMs !== undefined) next.pollIntervalMs = intIn(body.pollIntervalMs, 3000, 3600000, '轮询间隔（毫秒）')
    if (body.stablePolls !== undefined) next.stablePolls = intIn(body.stablePolls, 1, 5, '连续确认次数')
    if (body.vision !== undefined) {
      if (typeof body.vision !== 'boolean') throw new Error('vision 必须是布尔值')
      next.vision = body.vision
    }
    if (body.verification !== undefined) {
      if (typeof body.verification !== 'boolean') throw new Error('verification 必须是布尔值')
      next.verification = body.verification
    }
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') throw new Error('enabled 必须是布尔值')
      next.enabled = body.enabled
      this.store.paused = !body.enabled
    }
    const saved = { pollIntervalMs: next.pollIntervalMs, stablePolls: next.stablePolls }
    if (next.vision !== undefined) saved.vision = next.vision
    if (next.verification !== undefined) saved.verification = next.verification
    this.store.meta(KEY, JSON.stringify(saved))
    return next
  }

  setVisionFallback(value) {
    if (this.defaults.vision !== undefined) this.defaults.vision = Boolean(value)
  }
}

export class ProviderSettings {
  constructor(store, secrets) {
    this.store = store
    this.secrets = secrets
  }

  get() {
    let saved = {}
    try { saved = JSON.parse(this.store.meta(PROVIDER_KEY) || '{}') || {} } catch { saved = {} }
    return {
      baseUrl: typeof saved.baseUrl === 'string' ? saved.baseUrl : 'https://api.deepseek.com',
      model: typeof saved.model === 'string' ? saved.model : '',
      timeoutMs: Number.isInteger(saved.timeoutMs) ? saved.timeoutMs : 180000,
    }
  }

  key() { return this.secrets.get() }

  configured() {
    const p = this.get()
    return Boolean(p.baseUrl && p.model && this.key())
  }

  publicView() {
    const p = this.get()
    const key = this.key()
    return { configured: Boolean(key && p.model), baseUrl: p.baseUrl, model: p.model, timeoutMs: p.timeoutMs, hasKey: Boolean(key), maskedKey: key ? `••••••••${key.slice(-4)}` : '' }
  }

  save(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('模型配置必须是对象')
    const old = this.get()
    const next = {
      baseUrl: body.baseUrl === undefined ? old.baseUrl : validUrl(body.baseUrl),
      model: body.model === undefined ? old.model : String(body.model).trim().slice(0, 120),
      timeoutMs: body.timeoutMs === undefined ? old.timeoutMs : intIn(body.timeoutMs, 10000, 600000, '超时（毫秒）'),
    }
    if (!next.model) throw new Error('模型名不能为空')
    if (body.apiKey !== undefined) {
      const key = String(body.apiKey || '').trim()
      if (key) {
        if (key.length > 500) throw new Error('API Key 过长')
        this.secrets.set(key)
      } else if (body.clearKey === true) this.secrets.clear()
    }
    this.store.meta(PROVIDER_KEY, JSON.stringify(next))
    return this.publicView()
  }
}
