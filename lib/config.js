import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const ROOT = process.env.COURSETRACE_ROOT || PACKAGE_ROOT

export const DEFAULTS = Object.freeze({
  enabled: true,
  appPort: 8787,
  pollIntervalMs: 10000,
  stablePolls: 2,
  titleMinLen: 4,
  libraryDir: join(ROOT, '课程库'),
  dataDir: join(ROOT, 'data'),
  provider: null,
  model: null,
  maxTokens: 12000,
  maxAttempts: 3,
  retryBaseMs: 30000,
  maxTranscriptChunks: 8,
  transcriptChunkChars: 12000,
  pythonPath: null,
  /** off 关闭；auto 在已安装工作区转写运行时且公开字幕为空时，本地转写讲解音频。 */
  transcription: 'auto',
  transcriptionModel: 'small',
  transcriptionDevice: 'cpu',
  transcriptionComputeType: 'int8',
  transcriptionLanguage: 'zh',
  /** off 关闭；auto 在已安装本地画面依赖（yt-dlp、ffmpeg 与本地 OCR）时提取画面文字。 */
  vision: 'auto',
  visionMaxFrames: 24,
  visionMaxMinutes: 90,
  visionSceneThreshold: 0.03,
  visionMinGapSec: 2,
  /** off 关闭；auto 在生成终版笔记后逐条核验结论是否有证据支持。 */
  verification: 'auto',
  /** 知识库问答调用已配置文字模型的超时时间（毫秒）。 */
  askTimeoutMs: 90000,
  /** 知识图谱构建时单篇笔记模型抽取的超时时间（毫秒）。 */
  graphTimeoutMs: 120000,
  /** AI 生成复习题目时单篇笔记模型调用的超时时间（毫秒）。 */
  studyTimeoutMs: 120000,
  observationEnabled: true,
})

const numericPositive = ['pollIntervalMs', 'stablePolls', 'titleMinLen', 'maxTokens', 'maxAttempts', 'retryBaseMs', 'maxTranscriptChunks', 'transcriptChunkChars', 'appPort']

export function resolveConfig(raw = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('coursetrace: 配置必须是对象')
  const out = { ...DEFAULTS }
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue
    if (!(k in DEFAULTS)) throw new Error(`coursetrace: 未知配置项 "${k}"`)
    out[k] = v
  }
  for (const k of numericPositive) {
    if (typeof out[k] !== 'number' || !Number.isFinite(out[k]) || out[k] <= 0) throw new Error(`coursetrace: ${k} 必须是正数`)
  }
  for (const k of ['enabled', 'observationEnabled']) {
    if (typeof out[k] !== 'boolean') throw new Error(`coursetrace: ${k} 必须是布尔值`)
  }
  for (const k of ['provider', 'model', 'pythonPath']) {
    if (out[k] !== null && (typeof out[k] !== 'string' || !out[k].trim())) throw new Error(`coursetrace: ${k} 必须为 null 或非空字符串`)
  }
  if (!['off', 'auto'].includes(out.transcription)) throw new Error('coursetrace: transcription 必须是 off 或 auto')
  for (const k of ['transcriptionModel', 'transcriptionDevice', 'transcriptionComputeType', 'transcriptionLanguage']) {
    if (typeof out[k] !== 'string' || !out[k].trim()) throw new Error(`coursetrace: ${k} 必须是非空字符串`)
  }
  if (!['off', 'auto'].includes(out.vision)) throw new Error('coursetrace: vision 必须是 off 或 auto')
  if (!Number.isInteger(out.visionMaxFrames) || out.visionMaxFrames < 1 || out.visionMaxFrames > 60) throw new Error('coursetrace: visionMaxFrames 必须是 1 到 60 的整数')
  if (typeof out.visionMaxMinutes !== 'number' || !Number.isFinite(out.visionMaxMinutes) || out.visionMaxMinutes <= 0 || out.visionMaxMinutes > 600) throw new Error('coursetrace: visionMaxMinutes 必须是 0 到 600 之间的数字')
  if (typeof out.visionSceneThreshold !== 'number' || !Number.isFinite(out.visionSceneThreshold) || out.visionSceneThreshold <= 0 || out.visionSceneThreshold > 1) throw new Error('coursetrace: visionSceneThreshold 必须在 0 到 1 之间')
  if (typeof out.visionMinGapSec !== 'number' || !Number.isFinite(out.visionMinGapSec) || out.visionMinGapSec < 0 || out.visionMinGapSec > 120) throw new Error('coursetrace: visionMinGapSec 必须在 0 到 120 之间')
  if (!['off', 'auto'].includes(out.verification)) throw new Error('coursetrace: verification 必须是 off 或 auto')
  if (!Number.isInteger(out.askTimeoutMs) || out.askTimeoutMs < 5000 || out.askTimeoutMs > 180000) throw new Error('coursetrace: askTimeoutMs 必须是 5000 到 180000 之间的整数')
  if (!Number.isInteger(out.graphTimeoutMs) || out.graphTimeoutMs < 5000 || out.graphTimeoutMs > 300000) throw new Error('coursetrace: graphTimeoutMs 必须是 5000 到 300000 之间的整数')
  if (!Number.isInteger(out.studyTimeoutMs) || out.studyTimeoutMs < 5000 || out.studyTimeoutMs > 300000) throw new Error('coursetrace: studyTimeoutMs 必须是 5000 到 300000 之间的整数')
  out.libraryDir = String(out.libraryDir).trim()
  out.dataDir = String(out.dataDir).trim()
  if (!out.libraryDir || !out.dataDir) throw new Error('coursetrace: 资料目录和数据目录不能为空')
  return out
}

export function expandHome(p) {
  const s = String(p || '')
  return s === '~' ? homedir() : s.startsWith('~/') || s.startsWith('~\\') ? join(homedir(), s.slice(2)) : s
}
