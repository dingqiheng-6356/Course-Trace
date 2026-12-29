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
  out.libraryDir = String(out.libraryDir).trim()
  out.dataDir = String(out.dataDir).trim()
  if (!out.libraryDir || !out.dataDir) throw new Error('coursetrace: 资料目录和数据目录不能为空')
  return out
}

export function expandHome(p) {
  const s = String(p || '')
  return s === '~' ? homedir() : s.startsWith('~/') || s.startsWith('~\\') ? join(homedir(), s.slice(2)) : s
}
