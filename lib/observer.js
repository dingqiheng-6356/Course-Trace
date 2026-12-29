import { readFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { FOREGROUND_PS1, observationKey, parseForeground, selectSignalFromObservation } from './foreground.js'
import { applyClientLesson, readBilibiliClientLesson } from './bili-client-lesson.js'
import { errorText } from './util.js'

const execFileP = promisify(execFile)

/**
 * 可动态改间隔的前台观察器。它只在唯一拥有引擎的进程里运行；DSH 插件不再
 * 自己创建观察器。所有定时由服务端负责，页面只显示服务端给出的状态。
 */
export class ForegroundObserver {
  constructor({ service, store, config, log = () => {}, onChange = () => {}, pollForeground = null, nowFn = Date.now }) {
    this.service = service
    this.store = store
    this.config = config
    this.log = log
    this.onChange = onChange
    this.now = nowFn
    this.intervalMs = config.pollIntervalMs
    this.stablePolls = config.stablePolls
    this.running = false
    this.timer = null
    this.nextPollAt = null
    this.polling = false
    this.lastPollAt = null
    this.lastPollDurationMs = null
    this.lastResult = { kind: 'idle', message: '尚未轮询' }
    this.current = { matched: false, title: '', url: '', bvid: null, page: null, part: null, source: null, videoId: null, stableCount: 0, requiredPolls: this.stablePolls }
    this.pending = null
    this.ps1Path = join(config.dataDir, 'foreground.ps1')
    this.pollOutPath = join(config.dataDir, 'foreground.txt')
    this.pollForeground = pollForeground || this._defaultPoll.bind(this)
  }

  async _defaultPoll() {
    await execFileP('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', this.ps1Path, '-OutFile', this.pollOutPath], { timeout: 9000, windowsHide: true })
    const observed = parseForeground(readFileSync(this.pollOutPath, 'utf8'))
    try { return applyClientLesson(observed, readBilibiliClientLesson()) } catch { return observed }
  }

  _emit() {
    try { this.onChange() } catch { /* UI listeners must not break polling */ }
  }

  _clearTimer() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.nextPollAt = null
  }

  start() {
    this.running = true
    this._schedule(Math.min(1200, this.intervalMs))
    this._emit()
  }

  stop() {
    this.running = false
    this._clearTimer()
    this._emit()
  }

  _schedule(delay = this.intervalMs) {
    this._clearTimer()
    if (!this.running || this.store.paused) return
    this.nextPollAt = this.now() + delay
    this.timer = setTimeout(() => { this.runOnce('auto').catch((error) => this.log(`observer: ${errorText(error)}`)) }, delay)
    if (typeof this.timer.unref === 'function') this.timer.unref()
  }

  /** 设置页立即生效：不重启进程，不并发启动下一次观察。 */
  setIntervalMs(ms) {
    this.intervalMs = ms
    if (this.polling) return
    if (this.store.paused) { this._clearTimer(); this._emit(); return }
    this._schedule(ms)
    this._emit()
  }

  setStablePolls(n) {
    this.stablePolls = n
    this.current = { ...this.current, requiredPolls: n }
    if (this.pending && this.pending.count >= n) {
      this.pending = null
      this._schedule(0)
    }
    this._emit()
  }

  syncEnabled() {
    if (this.store.paused) {
      this._clearTimer()
      this.pending = null
      this.current = { ...this.current, matched: false, title: '', videoId: null, stableCount: 0, requiredPolls: this.stablePolls }
      this.lastResult = { kind: 'paused', message: '自动识别已暂停' }
      this._emit()
      return
    }
    if (!this.polling && !this.timer) {
      this.lastResult = { kind: 'idle', message: '已恢复，准备下一次轮询' }
      this._schedule(Math.min(1200, this.intervalMs))
      this._emit()
    }
  }

  /**
   * 定时器的最后一道保险：系统睡眠或事件循环停顿后，即使某个 setTimeout
   * 没有按时回来，只要确认没有正在进行的观察，就补排一次。正常轮询不受影响。
   */
  ensureAlive() {
    if (!this.running || this.polling || this.store.paused) return false
    const now = this.now()
    // 只给定时器一点正常迟到余量；补排不用跟整个轮询间隔一样久。
    const graceMs = Math.min(5000, Math.max(1000, this.intervalMs / 4))
    if (this.nextPollAt && now < this.nextPollAt + graceMs) return false
    this.lastResult = { kind: 'resuming', message: '正在恢复下一次轮询' }
    this.log('observer: 检测到轮询定时器停顿，自动补排下一次观察')
    this._schedule(0)
    this._emit()
    return true
  }

  async runOnce(trigger = 'manual') {
    if (this.polling) return { ok: true, status: 'busy' }
    if (this.store.paused) return { ok: false, status: 'paused', message: '自动识别已暂停，请先打开总开关' }
    this.polling = true
    this._clearTimer()
    const startedAt = this.now()
    this.lastPollAt = startedAt
    this.lastResult = { kind: 'polling', message: trigger === 'manual' ? '正在立即轮询…' : '正在检查 B 站课程窗口…' }
    this._emit()
    try {
      const obs = await this.pollForeground()
      this.lastPollDurationMs = this.now() - startedAt
      const signal = selectSignalFromObservation(obs, this.config.titleMinLen)
      if (!signal) {
        this.pending = null
        this.current = { matched: false, title: '', url: '', bvid: null, page: null, part: null, source: null, videoId: null, stableCount: 0, requiredPolls: this.stablePolls }
        this.lastResult = { kind: 'not_bilibili', message: '暂未发现 B 站课程视频' }
        this.service.setObservation({ proc: obs.proc, title: '', url: '', matched: false })
        return { ok: true, status: 'not_bilibili' }
      }
      const key = observationKey(signal)
      const shown = { matched: true, title: signal.title || 'B 站视频', url: signal.url || '', bvid: signal.bvid || null, page: signal.page || null, part: null, source: signal.source, videoId: null, requiredPolls: this.stablePolls }
      const existing = this.store.getSignal(key)
      // “unresolved”只是上次没能唯一确认，不是已处理；冷却后应允许重试，不能永久静默。
      const unresolvedRetry = existing?.status === 'unresolved' && this.now() - existing.updatedAt >= 120000
      if (existing && !unresolvedRetry) {
        this.pending = null
        const linkedVideo = existing.videoId ? this.store.getVideo(existing.videoId) : null
        const linkedVideoId = linkedVideo ? linkedVideo.id : null
        const linkedJob = linkedVideo ? this.store.getJob(linkedVideo.id) : null
        const organizing = linkedJob && ['queued', 'processing', 'retry'].includes(linkedJob.state)
        this.current = { ...shown, page: linkedVideo?.page ?? shown.page, part: linkedVideo?.part || null, videoId: linkedVideoId, stableCount: 0 }
        this.lastResult = existing.status === 'unresolved'
          ? { kind: 'unresolved', message: '还没确认当前视频，稍后会自动重试' }
          : { kind: 'already_known', message: linkedVideo ? (organizing ? '正在整理这一节的新笔记' : '正在查看这个视频已有的笔记') : '这个视频已经识别过，保持静默' }
        this.service.setObservation({ ...shown, proc: obs.proc })
        return { ok: true, status: 'already_known' }
      }
      if (!this.pending || this.pending.key !== key) this.pending = { key, count: 0, signal }
      this.pending.count += 1
      this.current = { ...shown, stableCount: this.pending.count, title: signal.title || 'B 站视频' }
      this.service.setObservation({ ...shown, proc: obs.proc })
      if (this.pending.count < this.stablePolls) {
        this.lastResult = { kind: 'stabilizing', message: `正在稳定确认（${this.pending.count}/${this.stablePolls}）` }
        return { ok: true, status: 'stabilizing' }
      }
      const acceptedSignal = this.pending.signal
      this.pending = null
      this.lastResult = { kind: 'accepting', message: '已稳定识别，正在检查课程…' }
      const result = await this.service.acceptSignal({ ...acceptedSignal, source: acceptedSignal.source || 'foreground' })
      let kind = result.status
      if (result.status === 'queued') this.lastResult = { kind, message: '新课程已加入整理队列' }
      else if (result.status === 'duplicate') this.lastResult = { kind, message: '视频已经处理过，保持静默' }
      else if (result.status === 'ignored') this.lastResult = { kind, message: `未作为新课程处理：${result.reason || '不是课程视频'}` }
      else { this.lastResult = { kind: 'failed', message: `暂时无法识别视频：${result.reason || '请稍后重试'}` } }
      if (result.videoId) {
        this.current = {
          ...this.current,
          videoId: result.videoId,
          page: result.page || this.current.page,
          part: result.part || this.current.part || null,
        }
      }
      this.log(`observation accepted=${JSON.stringify({ source: acceptedSignal.source, bvid: acceptedSignal.bvid || null, result: result.status, videoId: result.videoId || null })}`)
      return result
    } catch (error) {
      const message = errorText(error)
      this.lastResult = { kind: 'poll_error', message: `读取当前窗口失败：${message}` }
      this.log(`observe error: ${message}`)
      return { ok: false, status: 'poll_error', reason: message }
    } finally {
      this.polling = false
      this.lastPollDurationMs = this.now() - startedAt
      if (this.running && !this.store.paused) this._schedule(this.intervalMs)
      this._emit()
    }
  }

  snapshot() {
    return {
      enabled: !this.store.paused,
      intervalMs: this.intervalMs,
      requiredPolls: this.stablePolls,
      polling: this.polling,
      lastPollAt: this.lastPollAt,
      lastPollDurationMs: this.lastPollDurationMs,
      nextPollAt: this.nextPollAt,
      lastResult: this.lastResult,
      current: this.current,
    }
  }
}

export { FOREGROUND_PS1 }
