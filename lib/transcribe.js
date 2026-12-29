import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { errorText } from './util.js'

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
      await execFileP(python, args, {
        encoding: 'utf8', timeout: 45 * 60 * 1000, maxBuffer: 32 * 1024 * 1024, windowsHide: true,
        env: { ...process.env, PYTHONPATH: [runtimeDir, process.env.PYTHONPATH].filter(Boolean).join(';'), PYTHONIOENCODING: 'utf8' },
      })
      if (!existsSync(output)) return []
      const result = JSON.parse(readFileSync(output, 'utf8'))
      if (!result.ok) {
        log(`local transcription produced no text: ${result.error || 'unknown'}`)
        return []
      }
      return result.segments || []
    } catch (error) {
      log(`local transcription failed: ${errorText(error).slice(0, 800)}`)
      return []
    } finally {
      try { rmSync(work, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  }
}
