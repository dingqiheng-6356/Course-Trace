import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createLocalTranscriber } from '../lib/transcribe.js'
import { findPython } from '../lib/document.js'
import { resolveConfig } from '../lib/config.js'
import { tempRoot, removeTemp } from './helpers.js'

test('音频下载或转写异常必须抛出，不能伪装成没有语音的空字幕', async (t) => {
  const base = tempRoot('transcribe-wrapper')
  t.after(() => removeTemp(base))
  mkdirSync(join(base, '.runtime', 'asr', 'faster_whisper'), { recursive: true })
  mkdirSync(join(base, '.runtime', 'asr', 'yt_dlp'), { recursive: true })
  mkdirSync(join(base, 'data'), { recursive: true })
  const scriptPath = join(base, 'fake-asr.py')
  writeFileSync(scriptPath, [
    'import json, sys',
    'snapshot = json.load(open(sys.argv[1], encoding="utf-8"))',
    'mode = snapshot.get("mode")',
    'result = {"ok": mode == "ok", "segments": [{"fromMs": 0, "toMs": 1000, "text": "老师讲的内容", "origin": "asr"}] if mode == "ok" else []}',
    'if mode != "ok":',
    '    result["error"] = "本地转写没有产出讲解文本" if mode == "empty" else "SSL handshake failed"',
    '    result["code"] = "empty_transcript" if mode == "empty" else "transcription_failed"',
    'json.dump(result, open(sys.argv[2], "w", encoding="utf-8"), ensure_ascii=False)',
    'sys.exit(0 if result.get("ok") else 1)',
  ].join('\n'), 'utf8')
  const config = resolveConfig({ dataDir: join(base, 'data'), libraryDir: join(base, '库'), transcription: 'auto', transcriptionLanguage: 'zh' })
  const transcriber = createLocalTranscriber({ rootDir: base, config, python: findPython(), scriptPath })

  await assert.rejects(() => transcriber({ mode: 'error' }), /本地语音转写失败：SSL handshake failed/)
  assert.deepEqual(await transcriber({ mode: 'empty' }), [])
  assert.equal((await transcriber({ mode: 'ok' }))[0].text, '老师讲的内容')
})
