import { hms } from './util.js'

function clipText(value, max = 300) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}

function normalizeSegment(raw) {
  if (!raw || typeof raw !== 'object') return null
  const text = clipText(raw.text, 2000)
  if (!text) return null
  const fromRaw = Number(raw.fromMs)
  const toRaw = Number(raw.toMs)
  const fromMs = Number.isFinite(fromRaw) ? Math.max(0, Math.round(fromRaw)) : 0
  const toMs = Number.isFinite(toRaw) ? Math.max(fromMs, Math.round(toRaw)) : fromMs
  return { fromMs, toMs, text, origin: clipText(raw.origin || 'asr', 20) || 'asr' }
}

/**
 * 本地音频识别过程中的增量草稿会话。
 *
 * - 收到分段后按“字符数 / 片段数 / 最小间隔”批量触发，同一时间只允许一个总结请求。
 * - 每批输出追加为一个 liveDraft part，并携带讲解时段；模型会拿到上一段草稿用于衔接和修正。
 * - 识别结束后停止调度并等待在飞请求（有上限），之后把已生成的草稿作为终版整理的上下文。
 * - 任何模型失败只把当前 part 标成未完成，不影响音频识别和最终笔记。
 */
export class IncrementalDraftSession {
  constructor({ service, analyzer, video, config = {}, log = () => {}, now = Date.now }) {
    this.service = service
    this.analyzer = analyzer
    this.video = { id: video.id, title: video.title || '', part: video.part || '' }
    this.log = log
    this.now = now
    this.batchChars = Math.max(1, Number(config.incrementalBatchChars) || 180)
    this.batchSegments = Math.max(1, Number(config.incrementalBatchSegments) || 8)
    this.minIntervalMs = Math.max(0, Number(config.incrementalMinIntervalMs) || 0)
    this.maxCalls = Math.max(1, Number(config.incrementalMaxCalls) || 60)
    this.drainTimeoutMs = Math.max(50, Number(config.incrementalDrainTimeoutMs) || 15000)
    this.maxPending = Math.max(this.batchSegments, 120)
    this.pending = []
    this.parts = []
    this.previousText = ''
    this.inFlight = null
    this.timer = null
    this.stopping = false
    this.abandoned = false
    this.calls = 0
    this.lastCallAt = 0
    this.partCursor = 0
    this.totalSegments = 0
    this.totalChars = 0
    this.latestTimeMs = 0
    this.lastProgressAt = 0
    this.lastProgressSegments = 0
    this.lastSegmentKey = ''
  }

  get active() {
    return !this.stopping && !this.abandoned
  }

  push(rawSegment) {
    if (!this.active) return
    const segment = normalizeSegment(rawSegment)
    if (!segment) return
    const key = `${segment.fromMs}|${segment.toMs}|${segment.text}`
    if (key === this.lastSegmentKey) return
    this.lastSegmentKey = key
    this.totalSegments += 1
    this.totalChars += segment.text.length
    this.latestTimeMs = Math.max(this.latestTimeMs, segment.toMs || segment.fromMs)
    this.pending.push(segment)
    if (this.pending.length > this.maxPending) this.pending.splice(0, this.pending.length - this.maxPending)
    this._emitProgress(false)
    this._schedule()
  }

  _emitProgress(force) {
    const at = this.now()
    if (!force && this.lastProgressAt && at - this.lastProgressAt < 350) return
    if (force && this.lastProgressSegments === this.totalSegments) return
    this.lastProgressAt = at
    this.lastProgressSegments = this.totalSegments
    this.service.applyLiveEvent({
      type: 'asr-progress',
      videoId: this.video.id,
      segments: this.totalSegments,
      timeMs: this.latestTimeMs,
      chars: this.totalChars,
    })
  }

  _pendingChars() {
    let total = 0
    for (const segment of this.pending) total += segment.text.length
    return total
  }

  _ready() {
    if (!this.pending.length) return false
    if (this.pending.length >= this.batchSegments) return true
    return this._pendingChars() >= this.batchChars
  }

  _schedule() {
    if (this.stopping || this.abandoned || this.inFlight) return
    if (this.calls >= this.maxCalls) return
    if (!this._ready()) return
    const wait = Math.max(0, this.minIntervalMs - (this.now() - this.lastCallAt))
    if (wait > 0) {
      if (this.timer) return
      this.timer = setTimeout(() => {
        this.timer = null
        this._schedule()
      }, wait)
      if (typeof this.timer.unref === 'function') this.timer.unref()
      return
    }
    this._startCall()
  }

  _startCall() {
    const batch = this.pending.splice(0, this.pending.length)
    if (!batch.length) return
    const startMs = Math.min(...batch.map((s) => s.fromMs))
    const endMs = Math.max(...batch.map((s) => s.toMs))
    const index = this.partCursor
    this.partCursor += 1
    this.calls += 1
    this.lastCallAt = this.now()
    const label = endMs > startMs ? `${hms(startMs)}–${hms(endMs)}` : hms(startMs)
    this.service.applyLiveEvent({
      type: 'part-start',
      videoId: this.video.id,
      index,
      startMs,
      endMs,
      label,
      source: 'incremental',
      segments: batch.length,
      asrSegments: this.totalSegments,
      asrTimeMs: this.latestTimeMs,
      asrChars: this.totalChars,
      message: `正在随讲解整理 ${label} 的随堂草稿`,
    })
    let streamed = ''
    const run = (async () => {
      try {
        const text = await this.analyzer.incrementalDraft({
          video: this.video,
          segments: batch.map((s) => ({ ...s })),
          previousDraft: this.previousText,
          onDelta: (delta) => {
            if (this.abandoned || typeof delta !== 'string' || !delta) return
            streamed += delta
            this.service.applyLiveEvent({ type: 'delta', videoId: this.video.id, index, delta })
          },
        })
        if (this.abandoned) return
        const finalText = String(text ?? '').trim() || streamed.trim()
        if (!finalText) throw new Error('模型没有返回实时草稿内容')
        this.service.applyLiveEvent({ type: 'part-text', videoId: this.video.id, index, text: finalText })
        this.service.applyLiveEvent({ type: 'part-done', videoId: this.video.id, index, label })
        this.previousText = finalText.slice(-650)
        this.parts.push({ index, startMs, endMs, label, text: finalText })
      } catch (error) {
        if (this.abandoned) return
        const message = clipText(error?.message || error, 300) || '增量草稿未完成'
        this.service.applyLiveEvent({ type: 'part-error', videoId: this.video.id, index, message })
        this.log(`incremental draft failed ${this.video.id}: ${message}`)
      }
    })()
    const wrapped = run.finally(() => {
      if (this.inFlight === wrapped) this.inFlight = null
      if (!this.stopping && !this.abandoned) this._schedule()
    })
    this.inFlight = wrapped
  }

  /** 识别结束：停止新的增量请求，并补发一次最终进度。 */
  complete() {
    if (this.stopping) return
    this.stopping = true
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
    this._emitProgress(true)
  }

  /** 识别失败/取消：立即停止，忽略仍在飞行请求的后续输出。 */
  abort() {
    this.stopping = true
    this.abandoned = true
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
    this.pending = []
  }

  /** 等待当前唯一的总结请求结束（有上限），随后不再接受输出。 */
  async drain() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
    const current = this.inFlight
    if (!current) return
    let timer = null
    try {
      await Promise.race([
        current.catch(() => {}),
        new Promise((resolve) => {
          timer = setTimeout(resolve, this.drainTimeoutMs)
          if (typeof timer.unref === 'function') timer.unref()
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
    if (this.inFlight) {
      this.abandoned = true
      this.inFlight = null
    }
  }

  draftText() {
    return this.parts
      .filter((part) => part.text)
      .map((part, i) => `【实时草稿 ${i + 1}】\n${part.text}`)
      .join('\n\n')
  }
}
