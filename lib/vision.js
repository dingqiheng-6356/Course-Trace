import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { promisify } from 'node:util'
import { normalizeLocalVlmBaseUrl } from './vlm.js'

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

function clipText(value, max) {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim()
  return s.length > max ? s.slice(0, max) + '…' : s
}

function cleanConfidence(value) {
  const s = String(value || '').trim().toLowerCase()
  return ['high', 'medium', 'low'].includes(s) ? s : 'low'
}

function sanitizeVlmFrame(frame) {
  if (!frame || typeof frame !== 'object') return null
  const timeMs = Number(frame.timeMs ?? 0)
  if (!Number.isFinite(timeMs) || timeMs < 0) return null
  const rawTo = Number(frame.toMs ?? timeMs)
  const toMs = Number.isFinite(rawTo) ? Math.max(timeMs, rawTo) : timeMs
  const summary = clipText(frame.summary, 300)
  const elements = (Array.isArray(frame.elements) ? frame.elements : []).slice(0, 10).map((item) => ({
    name: clipText(item?.name, 120),
    detail: clipText(item?.detail, 240),
    relation: clipText(item?.relation, 200),
    confidence: cleanConfidence(item?.confidence),
  })).filter((item) => item.name || item.detail || item.relation)
  const formulaLatex = clipText(frame.formulaLatex, 400)
  let code = null
  if (frame.code && typeof frame.code === 'object' && frame.code.content) {
    const content = String(frame.code.content).replace(/\r\n?/g, '\n').trim().slice(0, 1200)
    if (content) code = { language: clipText(frame.code.language, 40), content }
  }
  const uncertain = (Array.isArray(frame.uncertain) ? frame.uncertain : []).map((x) => clipText(x, 160)).filter(Boolean).slice(0, 6)
  if (!summary && !elements.length && !formulaLatex && !code) return null
  return {
    timeMs: Math.round(timeMs),
    toMs: Math.round(toMs),
    engine: String(frame.engine || 'local-vlm').slice(0, 40),
    model: clipText(frame.model, 80),
    summary,
    structureType: clipText(frame.structureType, 30) || 'unknown',
    elements,
    formulaLatex,
    code,
    uncertain,
    confidence: cleanConfidence(frame.confidence),
    ocrConflict: Boolean(frame.ocrConflict),
  }
}

function sanitizeVlmResult(raw) {
  const allowed = new Set(['ok', 'failed', 'unavailable', 'empty', 'disabled', 'unconfigured', 'skipped', 'configured', 'no_text'])
  if (!raw || typeof raw !== 'object') {
    return { status: 'not_collected', engine: 'local-vlm', model: '', frames: [], reason: '', warning: '', stats: null }
  }
  let status = String(raw.status || '')
  if (!allowed.has(status)) status = Array.isArray(raw.frames) && raw.frames.length ? 'ok' : 'failed'
  const frames = (Array.isArray(raw.frames) ? raw.frames : []).map(sanitizeVlmFrame).filter(Boolean)
  let reason = clipText(raw.reason, 240)
  const warning = clipText(raw.warning, 240)
  if (status === 'ok' && !frames.length) {
    status = 'empty'
    reason = reason || '本地 VLM 没有返回可用解读'
  }
  if (status === 'no_text') status = 'empty'
  const stats = raw.stats && typeof raw.stats === 'object' ? {
    maxFrames: Number.isFinite(Number(raw.stats.maxFrames)) ? Number(raw.stats.maxFrames) : null,
    selectedFrames: Number(raw.stats.selectedFrames) || 0,
    attempted: Number(raw.stats.attempted) || 0,
    succeeded: Number(raw.stats.succeeded) || frames.length,
    failed: Number(raw.stats.failed) || 0,
    skipped: Number(raw.stats.skipped) || 0,
    timeoutMs: Number.isFinite(Number(raw.stats.timeoutMs)) ? Number(raw.stats.timeoutMs) : null,
  } : null
  return {
    status,
    engine: 'local-vlm',
    model: clipText(raw.model, 80),
    frames: status === 'ok' ? frames : [],
    reason,
    warning,
    stats,
  }
}

function buildVlmPayload(vlmConfig) {
  const raw = vlmConfig && typeof vlmConfig === 'object' ? vlmConfig : { enabled: false }
  const base = {
    enabled: Boolean(raw.enabled),
    baseUrl: String(raw.baseUrl || ''),
    model: String(raw.model || '').trim().slice(0, 120),
    timeoutMs: Number(raw.timeoutMs) || 60000,
    maxFrames: Number(raw.maxFrames) || 6,
  }
  if (raw.preflightError) return { ...base, preflightError: String(raw.preflightError).slice(0, 240) }
  if (!base.enabled) return { ...base, reason: String(raw.reason || '') }
  if (!base.model) return { ...base, reason: '未配置本地 VLM 模型名' }
  try {
    base.baseUrl = normalizeLocalVlmBaseUrl(base.baseUrl)
    return base
  } catch (error) {
    return { ...base, preflightError: String(error?.message || error).slice(0, 240) }
  }
}

function sanitizeResult(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, status: 'failed', engine: 'none', frames: [], vlm: sanitizeVlmResult(null), reason: '画面采集结果无法解析', error: '画面采集结果无法解析', stats: null }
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
    vlm: sanitizeVlmResult(raw?.vlm),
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
  return async function captureFrames(snapshot, vlmConfig = null) {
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
        vlm: buildVlmPayload(vlmConfig),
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
      return { ok: false, status: 'failed', engine: 'none', frames: [], vlm: sanitizeVlmResult(null), reason: detail, error: detail, stats: null }
    } finally {
      try { rmSync(work, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  }
}
