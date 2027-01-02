import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { promisify } from 'node:util'

const execFileP = promisify(execFile)

const MISSING_YTDLP = '未找到 yt-dlp（可运行 scripts\\setup_vision.ps1 安装）'
const MISSING_FFMPEG = '未找到 ffmpeg（可运行 scripts\\setup_vision.ps1 安装）'

/**
 * 探测本地画面采集依赖。画面理解默认 auto：只有存在 yt-dlp 与 imageio-ffmpeg
 * 时才尝试；Windows 内置 OCR 或可选的 RapidOCR 由 Python 脚本在运行时探测。
 */
export function detectVisionDeps(rootDir) {
  const dirs = [join(rootDir, '.runtime', 'vision'), join(rootDir, '.runtime', 'asr')]
  const has = (name) => dirs.some((dir) => existsSync(join(dir, name)))
  const hasYtDlp = has('yt_dlp')
  const hasFfmpeg = has('imageio_ffmpeg')
  const hasRapidOcr = has('rapidocr_onnxruntime')
  let reason = ''
  if (!hasYtDlp) reason = MISSING_YTDLP
  else if (!hasFfmpeg) reason = MISSING_FFMPEG
  else if (process.platform !== 'win32' && !hasRapidOcr) reason = '非 Windows 环境需要安装 RapidOCR（可运行 scripts\\setup_vision.ps1 -WithRapidOcr）'
  return {
    dirs,
    hasYtDlp,
    hasFfmpeg,
    hasRapidOcr,
    available: hasYtDlp && hasFfmpeg && (process.platform === 'win32' || hasRapidOcr),
    reason,
  }
}

function normalizeFrame(frame, fallbackEngine) {
  if (!frame || typeof frame !== 'object') return null
  const text = String(frame.text || '').replace(/\s+/g, ' ').trim().slice(0, 1200)
  if (!text) return null
  const timeMs = Number(frame.timeMs ?? frame.fromMs ?? 0)
  const toMs = Number(frame.toMs ?? timeMs)
  if (!Number.isFinite(timeMs) || timeMs < 0) return null
  const safeTo = Number.isFinite(toMs) ? Math.max(timeMs, toMs) : timeMs
  return {
    timeMs: Math.round(timeMs),
    toMs: Math.round(safeTo),
    text,
    engine: String(frame.engine || fallbackEngine || 'ocr').slice(0, 40),
  }
}

function humanReason(raw) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim()
  if (!text) return ''
  const map = {
    no_local_ocr: '未找到可用的本地文字识别',
    no_chinese_ocr_language: 'Windows 未安装中文文字识别语言包',
    ocr_engine_unavailable: 'Windows 内置文字识别不可用',
    ocr_script_missing: '缺少本地文字识别脚本',
    windows_ocr_unavailable: 'Windows 内置文字识别不可用',
  }
  if (map[text]) return map[text]
  if (text.startsWith('ocr_probe_failed:')) return `本地文字识别探测失败：${text.slice('ocr_probe_failed:'.length).trim()}`.slice(0, 200)
  return text.slice(0, 300)
}

function sanitizeResult(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, status: 'failed', engine: 'none', frames: [], reason: '画面采集结果无法解析', error: '画面采集结果无法解析', stats: null }
  }
  const framesIn = Array.isArray(raw.frames) ? raw.frames : []
  const engine = String(raw?.engine || 'none').slice(0, 40)
  const frames = framesIn.map((frame) => normalizeFrame(frame, engine)).filter(Boolean)
  const ok = raw?.ok !== false
  const status = String(raw?.status || (ok ? (frames.length ? 'ok' : 'no_text') : 'failed'))
  const reason = humanReason(raw?.reason || raw?.error || '')
  return {
    ok,
    status,
    engine,
    frames: ok ? frames : [],
    reason,
    error: ok ? '' : String(raw?.error || reason || '画面采集失败').slice(0, 400),
    stats: raw?.stats && typeof raw.stats === 'object' ? raw.stats : null,
  }
}

/**
 * 可选本地画面采集器（对应 scripts/capture_frames.py）。config.vision 为 off
 * 或缺少本地依赖时返回 null；采集失败由调用方记录并继续原有笔记流程，绝不阻断。
 */
export function createFrameCapture({ rootDir, config, python, scriptPath, log = () => {}, deps = null }) {
  if (config.vision === 'off') return null
  const resolved = deps || detectVisionDeps(rootDir)
  if (!resolved.available) return null
  const runtimePath = resolved.dirs.join(delimiter)
  log(`local vision capture enabled: maxFrames=${config.visionMaxFrames} maxMinutes=${config.visionMaxMinutes}`)
  return async function captureFrames(snapshot) {
    mkdirSync(join(config.dataDir, 'tmp'), { recursive: true })
    const work = mkdtempSync(join(config.dataDir, 'tmp', 'vision-'))
    const input = join(work, 'snapshot.json')
    const output = join(work, 'frames.json')
    try {
      const minimal = {
        bvid: snapshot.bvid || '',
        cid: snapshot.cid || '',
        page: snapshot.page || 1,
        durationSec: snapshot.durationSec || 0,
        title: snapshot.title || '',
        url: snapshot.url || '',
      }
      writeFileSync(input, JSON.stringify(minimal), 'utf8')
      const args = [
        scriptPath, input, output,
        '--max-frames', String(config.visionMaxFrames),
        '--max-minutes', String(config.visionMaxMinutes),
        '--scene-threshold', String(config.visionSceneThreshold),
        '--min-gap', String(config.visionMinGapSec),
      ]
      let childError = null
      try {
        await execFileP(python, args, {
          encoding: 'utf8',
          timeout: 45 * 60 * 1000,
          maxBuffer: 16 * 1024 * 1024,
          windowsHide: true,
          env: {
            ...process.env,
            PYTHONPATH: [runtimePath, process.env.PYTHONPATH].filter(Boolean).join(delimiter),
            COURSETRACE_RUNTIME_DIRS: runtimePath,
            PYTHONIOENCODING: 'utf8',
          },
        })
      } catch (error) {
        childError = error
      }
      let raw = null
      if (existsSync(output)) {
        try { raw = JSON.parse(readFileSync(output, 'utf8')) } catch { /* 下面统一处理 */ }
      }
      if (raw) return sanitizeResult(raw)
      const detail = String(childError?.stderr || childError?.message || '画面采集没有返回结果')
        .replace(/\s+/g, ' ').trim().slice(0, 400)
      log(`local vision capture returned no result: ${detail}`)
      return { ok: false, status: 'failed', engine: 'none', frames: [], reason: detail, error: detail, stats: null }
    } finally {
      try { rmSync(work, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  }
}
