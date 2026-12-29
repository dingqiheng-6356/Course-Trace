import { LlmAnalyzer } from './analyzer.js'
import { errorText } from './util.js'

function normalizeBase(baseUrl) {
  return String(baseUrl || '').trim().replace(/\/+$/, '')
}

function endpoint(baseUrl) {
  const b = normalizeBase(baseUrl)
  if (/\/chat\/completions$/i.test(b)) return b
  return b + '/chat/completions'
}

function parseError(text, status) {
  try {
    const j = JSON.parse(text)
    return j?.error?.message || j?.message || `HTTP ${status}`
  } catch {
    return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 260) || `HTTP ${status}`
  }
}

/**
 * 不依赖 DSH 的 OpenAI 兼容 Chat Completions 客户端。只支持文本 + JSON 输出，
 * 流式读取用于及时发现取消/超时，最终仍返回完整文本供 analyzer 校验结构。
 */
export class HttpChatAnalyzer extends LlmAnalyzer {
  constructor(config, provider, key, { fetchImpl = globalThis.fetch } = {}) {
    super({}, config)
    this.provider = provider
    this.key = key
    this.fetchImpl = fetchImpl
  }

  resolveModel() { return { provider: 'openai-compatible', model: this.provider.model } }

  async complete({ system, prompt, maxTokens, onDelta = null }) {
    if (!this.key) throw new Error('尚未配置模型 API Key')
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(new Error('模型请求超时')), this.provider.timeoutMs || 180000)
    try {
      const requestBody = {
        model: this.provider.model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: prompt },
        ],
        max_tokens: maxTokens || this.config.maxTokens,
        temperature: 0.2,
        stream: true,
      }
      // 百炼 qwen3.5+ 默认开启思考，会为每次结构化整理额外生成推理 token。
      // 课程笔记只需抽取和校验，关闭思考明显更省 token；其他兼容端点不加该字段。
      if (/dashscope(?:-intl)?\.aliyuncs\.com/i.test(this.provider.baseUrl) && /^qwen3\.[5-9]/i.test(this.provider.model)) {
        requestBody.enable_thinking = false
      }
      const response = await this.fetchImpl(endpoint(this.provider.baseUrl), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.key}`,
        },
        body: JSON.stringify(requestBody),
        signal: ac.signal,
      })
      if (!response.ok) throw new Error(`模型接口错误：${parseError(await response.text(), response.status)}`)
      const type = response.headers.get('content-type') || ''
      if (type.includes('application/json')) {
        const data = await response.json()
        const text = String(data?.choices?.[0]?.message?.content || data?.output_text || '')
        if (text && typeof onDelta === 'function') { try { onDelta(text) } catch { /* 页面展示失败不能中断模型输出 */ } }
        return text
      }
      if (!response.body) throw new Error('模型接口没有返回内容')
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let text = ''
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split(/\r?\n/)
        buffer = lines.pop() || ''
        for (const line of lines) {
          const trimmed = line.trim()
          if (!trimmed.startsWith('data:')) continue
          const payload = trimmed.slice(5).trim()
          if (!payload || payload === '[DONE]') continue
          try {
            const json = JSON.parse(payload)
            const delta = json?.choices?.[0]?.delta?.content ?? json?.choices?.[0]?.text ?? ''
            if (typeof delta === 'string') {
              text += delta
              if (delta && typeof onDelta === 'function') { try { onDelta(delta) } catch { /* 页面展示失败不能中断模型输出 */ } }
            }
            if (json?.error?.message) throw new Error(`模型接口错误：${json.error.message}`)
          } catch (error) {
            if (error instanceof SyntaxError) continue
            throw error
          }
        }
      }
      if (!text.trim()) throw new Error('模型接口返回了空内容')
      return text
    } catch (error) {
      if (error?.name === 'AbortError' || ac.signal.aborted) throw new Error('模型请求超时或已取消')
      throw new Error(errorText(error))
    } finally {
      clearTimeout(timer)
    }
  }
}

export async function testProvider(provider, key, fetchImpl = globalThis.fetch) {
  if (!key) throw new Error('请填写 API Key')
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), Math.min(provider.timeoutMs || 30000, 30000))
  try {
    const response = await fetchImpl(endpoint(provider.baseUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: provider.model, messages: [{ role: 'user', content: '只回复 OK' }], max_tokens: 8, temperature: 0, stream: false }),
      signal: ac.signal,
    })
    if (!response.ok) throw new Error(parseError(await response.text(), response.status))
    return { ok: true }
  } catch (error) {
    if (ac.signal.aborted) throw new Error('连接测试超时')
    throw new Error(errorText(error))
  } finally {
    clearTimeout(timer)
  }
}
