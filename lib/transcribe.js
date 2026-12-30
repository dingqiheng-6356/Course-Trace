import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'

const execFileP = promisify(execFile)

/**
 * 可选本地转写器。只有用户在工作区 .runtime/asr 安装了依赖才会生效；
 * 默认 auto 也仅在这种已安装的情况下才下载音频和模型，完全离线可选。
 */
export function createLocalTranscriber({ rootDir, config, python, scriptPath, log = () => {} }) {
  if (config.transcription === 'off') return null
  const runtimeDir = join(rootDir, '.runtime', 'asr')
  if (!existsSync(join(runtimeDir, 'faster_whisper')) || !existsSync(join(runtimeDir, 'yt_dlp'))) return null
  log(`local transcription enabled: model=${config.transcriptionModel} device=${config.transcriptionDevice}`)
  return async function transcribe(snapshot) {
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
      let childError = null
      try {
        await execFileP(python, args, {
          encoding: 'utf8', timeout: 45 * 60 * 1000, maxBuffer: 32 * 1024 * 1024, windowsHide: true,
          env: { ...process.env, PYTHONPATH: [runtimeDir, process.env.PYTHONPATH].filter(Boolean).join(';'), PYTHONIOENCODING: 'utf8' },
        })
      } catch (error) { childError = error }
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
      const rawDetail = result?.error || childError?.stderr || childError?.message || '本地转写没有返回有效结果'
      const detail = String(rawDetail).replace(/\s+/g, ' ').trim().slice(0, 600)
      log(`local transcription failed: ${detail}`)
      throw new Error(`本地语音转写失败：${detail}`)
    } finally {
      try { rmSync(work, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  }
}
