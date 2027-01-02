import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

const DEFAULT_TIMEOUT_MS = 45 * 60 * 1000
const DEFAULT_MAX_LINE_BYTES = 1024 * 1024
const DEFAULT_MAX_STDOUT_BYTES = 32 * 1024 * 1024
const DEFAULT_MAX_STDERR_BYTES = 64 * 1024
const DEFAULT_MAX_SEGMENTS = 50000

function clip(value, max = 600) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}

function normalizeSegment(raw, fallbackIndex) {
  if (!raw || typeof raw !== 'object') return null
  const text = String(raw.text ?? '').replace(/\s+/g, ' ').trim()
  if (!text) return null
  const fromRaw = Number(raw.fromMs)
  const toRaw = Number(raw.toMs)
  const fromMs = Number.isFinite(fromRaw) ? Math.max(0, Math.round(fromRaw)) : 0
  const toMs = Number.isFinite(toRaw) ? Math.max(fromMs, Math.round(toRaw)) : fromMs
  const indexRaw = Number(raw.index ?? fallbackIndex)
  return {
    index: Number.isInteger(indexRaw) && indexRaw >= 0 ? indexRaw : null,
    fromMs,
    toMs,
    text,
    origin: clip(raw.origin || 'asr', 20) || 'asr',
  }
}

/**
 * 增量转写协议的有序收集器。Python 按 1 开始的序号依次吐出 segment 事件，
 * 这里按序号去重并在缺号时先缓存、补齐后再按顺序交出，避免漏段、重复或乱序。
 */
export class SegmentCollector {
  constructor({ onSegment = null, maxSegments = DEFAULT_MAX_SEGMENTS } = {}) {
    this.onSegment = typeof onSegment === 'function' ? onSegment : null
    this.maxSegments = maxSegments
    this.expected = null
    this.buffered = new Map()
    this.emitted = new Map()
    this.seenKeys = new Set()
    this.overflow = false
  }

  _deliver(seg) {
    const out = { fromMs: seg.fromMs, toMs: seg.toMs, text: seg.text, origin: seg.origin }
    this.emitted.set(seg.index, out)
    if (this.onSegment) {
      try { this.onSegment({ ...out }) } catch { /* 页面/服务回调失败不能中断转写流 */ }
    }
  }

  _drain() {
    if (this.expected === null) return
    while (this.buffered.has(this.expected)) {
      const seg = this.buffered.get(this.expected)
      this.buffered.delete(this.expected)
      this._deliver(seg)
      this.expected += 1
    }
  }

  push(raw, fallbackIndex = null) {
    if (this.overflow) return false
    const seg = normalizeSegment(raw, fallbackIndex)
    if (!seg) return false
    if (seg.index === null) {
      seg.index = this.expected !== null
        ? this.expected
        : Math.max(0, ...this.emitted.keys(), ...this.buffered.keys()) + 1
    }
    if (this.expected === null) this.expected = seg.index === 0 ? 0 : 1
    if (seg.index < this.expected) return false
    if (this.buffered.has(seg.index)) return false
    const key = `${seg.fromMs}|${seg.toMs}|${seg.text}`
    if (this.seenKeys.has(key)) return false
    if (this.emitted.size + this.buffered.size >= this.maxSegments) {
      this.overflow = true
      return false
    }
    this.seenKeys.add(key)
    this.buffered.set(seg.index, seg)
    this._drain()
    return true
  }

  /** 流结束时把尚未补齐的缓存段按序号顺序交出，保证不漏段且不乱序。 */
  flushAll() {
    if (!this.buffered.size) return
    const keys = [...this.buffered.keys()].sort((a, b) => a - b)
    for (const key of keys) {
      const seg = this.buffered.get(key)
      this.buffered.delete(key)
      this._deliver(seg)
    }
    if (this.expected !== null) this.expected = Math.max(this.expected, ...keys) + 1
  }

  segments() {
    return [...this.emitted.entries()].sort((a, b) => a[0] - b[0]).map(([, seg]) => ({ ...seg }))
  }
}

/**
 * 可选本地转写器。只有用户在工作区 .runtime/asr 安装了依赖才会生效；
 * 默认 auto 也仅在这种已安装的情况下才下载音频和模型，完全离线可选。
 *
 * 通过 spawn 逐行读取 transcribe.py 的 JSONL stdout，每产出一段就回调 onSegment，
 * 让服务层在识别尚未结束时就能生成增量草稿；最终仍返回完整 segments，
 * 错误（下载、模型、转写中断、超时、取消）按原有可重试错误向上抛出。
 */
export function createLocalTranscriber({ rootDir, config, python, scriptPath, log = () => {}, limits = {} }) {
  if (config.transcription === 'off') return null
  const runtimeDir = join(rootDir, '.runtime', 'asr')
  if (!existsSync(join(runtimeDir, 'faster_whisper')) || !existsSync(join(runtimeDir, 'yt_dlp'))) return null
  const maxLineBytes = Number(limits.maxLineBytes) > 0 ? Number(limits.maxLineBytes) : DEFAULT_MAX_LINE_BYTES
  const maxStdoutBytes = Number(limits.maxStdoutBytes) > 0 ? Number(limits.maxStdoutBytes) : DEFAULT_MAX_STDOUT_BYTES
  const maxStderrBytes = Number(limits.maxStderrBytes) > 0 ? Number(limits.maxStderrBytes) : DEFAULT_MAX_STDERR_BYTES
  const maxSegments = Number(limits.maxSegments) > 0 ? Number(limits.maxSegments) : DEFAULT_MAX_SEGMENTS
  log(`local transcription enabled: model=${config.transcriptionModel} device=${config.transcriptionDevice}`)
  return async function transcribe(snapshot, options = {}) {
    const onSegment = typeof options.onSegment === 'function' ? options.onSegment : null
    const requestedTimeout = Number(options.timeoutMs ?? config.transcriptionTimeoutMs)
    const timeoutMs = Number.isFinite(requestedTimeout) && requestedTimeout > 0 ? requestedTimeout : DEFAULT_TIMEOUT_MS
    const signal = options.signal && typeof options.signal.addEventListener === 'function' ? options.signal : null
    mkdirSync(join(config.dataDir, 'tmp'), { recursive: true })
    const work = mkdtempSync(join(config.dataDir, 'tmp', 'asr-'))
    const input = join(work, 'snapshot.json')
    const output = join(work, 'transcript.json')
    try {
      writeFileSync(input, JSON.stringify(snapshot), 'utf8')
      const args = [
        scriptPath, input, output,
        '--model', config.transcriptionModel,
        '--models-dir', join(config.dataDir, 'models'),
        '--device', config.transcriptionDevice,
        '--compute-type', config.transcriptionComputeType,
        '--language', config.transcriptionLanguage,
      ]
      const collector = new SegmentCollector({ onSegment, maxSegments })
      let timedOut = false
      let aborted = false
      let protocolError = ''
      let stdoutBytes = 0
      let stderrTail = ''
      let stdoutBuffer = ''
      let spawnError = null
      let streamError = null
      let exitCode = null
      let exitSignal = null
      let settling = false

      const child = spawn(python, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          PYTHONPATH: [runtimeDir, process.env.PYTHONPATH].filter(Boolean).join(';'),
          PYTHONIOENCODING: 'utf8',
          PYTHONUNBUFFERED: '1',
        },
      })
      const decoder = new StringDecoder('utf8')
      const killChild = () => {
        if (settling) return
        try { child.kill() } catch { /* ignore */ }
        // Windows 上子进程可能还有 python 启动的孙进程；超时/取消时强制结束。
        setTimeout(() => { try { child.kill('SIGKILL') } catch { /* ignore */ } }, 1500).unref?.()
      }

      const parseLine = (line) => {
        const text = line.trim()
        if (!text) return
        let event
        try { event = JSON.parse(text) } catch { return /* 单个坏行不能破坏整段流 */ }
        if (!event || typeof event !== 'object' || Array.isArray(event)) return
        if (event.type === 'segment') collector.push(event)
        else if (event.type === 'error' && !streamError) {
          streamError = String(event.error || '').replace(/\s+/g, ' ').trim().slice(0, 300) || '本地转写失败'
        }
      }

      child.stdout.on('data', (chunk) => {
        if (protocolError) return
        stdoutBytes += chunk.length
        if (stdoutBytes > maxStdoutBytes) {
          protocolError = `本地转写输出超过上限（${Math.round(maxStdoutBytes / 1024)} KB）`
          killChild()
          return
        }
        stdoutBuffer += decoder.write(chunk)
        let newlineAt
        while ((newlineAt = stdoutBuffer.indexOf('\n')) >= 0) {
          const line = stdoutBuffer.slice(0, newlineAt)
          stdoutBuffer = stdoutBuffer.slice(newlineAt + 1)
          if (Buffer.byteLength(line, 'utf8') > maxLineBytes) {
            protocolError = '本地转写单行事件过长，已停止读取'
            killChild()
            return
          }
          parseLine(line)
        }
        if (stdoutBuffer.length > maxLineBytes) {
          protocolError = '本地转写单行事件过长，已停止读取'
          killChild()
        }
      })
      child.stderr.on('data', (chunk) => {
        const text = decoder.write(chunk)
        stderrTail = (stderrTail + text).slice(-maxStderrBytes)
      })
      child.on('error', (error) => { spawnError = error })
      child.on('close', (code, sig) => {
        exitCode = code
        exitSignal = sig
        if (!protocolError) {
          const rest = stdoutBuffer + decoder.end()
          stdoutBuffer = ''
          if (rest) {
            try {
              if (Buffer.byteLength(rest, 'utf8') <= maxLineBytes) parseLine(rest)
            } catch { /* ignore */ }
          }
          collector.flushAll()
        }
      })

      const timer = setTimeout(() => {
        timedOut = true
        killChild()
      }, timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
      const onAbort = () => { aborted = true; killChild() }
      if (signal) {
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      }

      try {
        await new Promise((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) { settling = true; resolve(); return }
          child.once('close', () => { settling = true; resolve() })
        })
      } finally {
        clearTimeout(timer)
        if (signal) signal.removeEventListener('abort', onAbort)
      }

      if (timedOut) throw new Error('本地转写超时，已停止等待')
      if (aborted) throw new Error('本地转写已取消')
      if (protocolError) throw new Error(protocolError)
      if (collector.overflow) throw new Error('本地转写片段数量超过上限')

      let result = null
      if (existsSync(output)) {
        try { result = JSON.parse(readFileSync(output, 'utf8')) } catch { /* 下面统一报错 */ }
      }
      if (result?.ok && Array.isArray(result.segments)) return result.segments
      // 识别成功但整段音频没有人声，才算“没有讲解正文”；下载/转写异常
      // 不能伪装成空字幕，否则页面会错误地生成一份仅凭简介的“初步地图”。
      if (result?.code === 'empty_transcript' || (!result?.code && /没有产出.{0,4}文本/.test(result?.error || ''))) {
        log(`local transcription produced no speech: ${result?.error || 'unknown'}`)
        return []
      }
      // 新版本 streaming 脚本即使结果文件尚未写出，只要流式段完整且正常退出也可用。
      if (!result && exitCode === 0 && !spawnError && collector.segments().length) {
        return collector.segments()
      }
      const rawDetail = result?.error
        || streamError
        || spawnError?.message
        || clip(stderrTail, 600)
        || (exitSignal ? `本地转写进程被信号 ${exitSignal} 终止` : '')
        || (exitCode !== null && exitCode !== 0 ? `本地转写进程退出码 ${exitCode}` : '')
        || '本地转写没有返回有效结果'
      const detail = String(rawDetail).replace(/\s+/g, ' ').trim().slice(0, 600)
      log(`local transcription failed: ${detail}`)
      throw new Error(`本地语音转写失败：${detail}`)
    } finally {
      try { rmSync(work, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  }
}
