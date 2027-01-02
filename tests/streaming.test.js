import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createLocalTranscriber, SegmentCollector } from '../lib/transcribe.js'
import { resolveConfig } from '../lib/config.js'
import { findPython } from '../lib/document.js'
import { LlmAnalyzer } from '../lib/analyzer.js'
import { buildEvidence } from '../lib/evidence.js'
import { CourseTraceDaemon } from '../lib/daemon.js'
import { FakeAnalyzer, FakeBili, makeService, root as projectRoot, tempRoot, removeTemp } from './helpers.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(fn, { timeoutMs = 5000, intervalMs = 15, label = 'condition' } = {}) {
  const start = Date.now()
  let lastError = null
  while (Date.now() - start < timeoutMs) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) { lastError = error }
    await sleep(intervalMs)
  }
  throw new Error(`等待超时（${label}）${lastError ? `：${lastError.message}` : ''}`)
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

function installFakeLocalRuntime(base) {
  mkdirSync(join(base, '.runtime', 'asr', 'faster_whisper'), { recursive: true })
  mkdirSync(join(base, '.runtime', 'asr', 'yt_dlp'), { recursive: true })
  mkdirSync(join(base, 'data'), { recursive: true })
}

function fakeBiliWith(rows) {
  const bili = new FakeBili()
  for (const [bvid, row] of Object.entries(rows)) bili.rows.set(bvid, row)
  return bili
}

function makeStreamingAnalyzer({ draftImpl = null, onDraftCall = null } = {}) {
  const base = new FakeAnalyzer()
  const state = {
    draftCalls: [], analyzeCalls: [], inflight: 0, maxInflight: 0,
    draftImpl: draftImpl || (async ({ segments }) => `主题：随堂草稿\n视频要点：\n- ${segments.map((s) => s.text).join('；')}`),
  }
  const analyzer = {
    state,
    async classify(args) { return base.classify(args) },
    async incrementalDraft(args) {
      state.inflight += 1
      state.maxInflight = Math.max(state.maxInflight, state.inflight)
      const record = {
        video: args.video,
        segments: args.segments.map((s) => ({ ...s })),
        previousDraft: args.previousDraft || '',
        at: Date.now(),
      }
      state.draftCalls.push(record)
      if (onDraftCall) onDraftCall(record, state)
      try {
        const text = String(await state.draftImpl({ ...args, callIndex: state.draftCalls.length, state }))
        if (typeof args.onDelta === 'function' && text) {
          const mid = Math.max(1, Math.floor(text.length / 2))
          args.onDelta(text.slice(0, mid))
          args.onDelta(text.slice(mid))
        }
        return text
      } finally {
        state.inflight -= 1
      }
    },
    async analyze(args) {
      state.analyzeCalls.push({
        preDraftText: args.preDraftText || '',
        evidenceCount: args.evidence?.length || 0,
        at: Date.now(),
      })
      // 真实 LlmAnalyzer 在已有增量草稿时不会重跑 streamDrafts；这里去掉 FakeAnalyzer 的流式事件，避免与已有增量 part 混在一起。
      return base.analyze({ ...args, onLive: null })
    },
  }
  return analyzer
}

function makeAsrSegments(count = 4) {
  const texts = [
    'Hook 让函数组件可以复用状态逻辑。',
    '依赖数组决定 effect 何时重新执行。',
    '清理函数会在组件卸载前执行。',
    '自定义 Hook 可以把状态逻辑提取出来复用。',
    '不要在循环或条件语句中调用 Hook。',
    '对象类型的依赖需要保持引用稳定。',
  ]
  return Array.from({ length: count }, (_, i) => ({
    fromMs: i * 10000,
    toMs: i * 10000 + 6000,
    text: texts[i % texts.length],
    origin: 'asr',
  }))
}

test('transcribe.py 逐段输出 JSONL、stdout 只含结构化事件、stderr 保留日志并写出最终结果', async (t) => {
  const base = tempRoot('stream-python')
  t.after(() => removeTemp(base))
  mkdirSync(join(base, 'scripts'), { recursive: true })
  mkdirSync(join(base, '.runtime', 'asr', 'faster_whisper'), { recursive: true })
  mkdirSync(join(base, '.runtime', 'asr', 'yt_dlp'), { recursive: true })
  mkdirSync(join(base, 'data'), { recursive: true })
  copyFileSync(join(projectRoot, 'scripts', 'transcribe.py'), join(base, 'scripts', 'transcribe.py'))
  writeFileSync(join(base, '.runtime', 'asr', 'yt_dlp', '__init__.py'), [
    'import os',
    'class YoutubeDL:',
    '    def __init__(self, opts): self.opts = opts',
    '    def __enter__(self): return self',
    '    def __exit__(self, *a): return False',
    '    def extract_info(self, url, download=True):',
    "        path = self.opts['outtmpl'].replace('%(ext)s', 'webm')",
    "        with open(path, 'wb') as f: f.write(b'fake-audio')",
    "        return {'title': 'fake'}",
  ].join('\n'), 'utf8')
  writeFileSync(join(base, '.runtime', 'asr', 'faster_whisper', '__init__.py'), [
    'import time',
    'class _Seg:',
    '    def __init__(self, start, end, text):',
    '        self.start, self.end, self.text = start, end, text',
    'class WhisperModel:',
    '    def __init__(self, *a, **k): pass',
    '    def transcribe(self, audio, **kwargs):',
    '        def gen():',
    "            rows = [(0, 2, '第一段讲解：Hook 复用状态逻辑。'), (2, 4, '第二段讲解：依赖数组决定执行时机。'), (4, 6, '第三段讲解：清理函数在卸载前执行。')]",
    '            for s, e, text in rows:',
    '                time.sleep(0.18)',
    '                yield _Seg(s, e, "  " + text + "  ")',
    "        info = type('Info', (), {'language': 'zh', 'duration': 6.0})()",
    '        return gen(), info',
  ].join('\n'), 'utf8')
  const script = join(base, 'scripts', 'transcribe.py')
  const python = findPython()
  const snapshot = join(base, 'snap.json')
  writeFileSync(snapshot, JSON.stringify({ bvid: 'BVSTREAM', page: 1, url: 'https://www.bilibili.com/video/BVSTREAM/?p=1' }), 'utf8')
  const output = join(base, 'out.json')
  // 直接运行脚本，验证 stdout 每行都是合法结构化事件，而日志都在 stderr。
  const protocolEvents = []
  const stderrChunks = []
  const child = spawn(python, [script, snapshot, output], {
    windowsHide: true,
    env: { ...process.env, PYTHONIOENCODING: 'utf8', PYTHONPATH: join(base, '.runtime', 'asr') },
  })
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    for (const line of chunk.split(/\r?\n/)) {
      if (!line.trim()) continue
      protocolEvents.push({ at: Date.now(), event: JSON.parse(line) })
    }
  })
  child.stderr.on('data', (chunk) => { stderrChunks.push(chunk) })
  await new Promise((resolve) => child.on('close', resolve))
  const segments = protocolEvents.filter((e) => e.event.type === 'segment')
  assert.equal(segments.length, 3)
  assert.deepEqual(segments.map((e) => e.event.index), [1, 2, 3])
  assert.deepEqual(segments.map((e) => e.event.fromMs), [0, 2000, 4000])
  assert.equal(segments[0].event.text, '第一段讲解：Hook 复用状态逻辑。')
  assert.equal(segments[0].event.origin, 'asr')
  const done = protocolEvents.at(-1).event
  assert.equal(done.type, 'done')
  assert.equal(done.ok, true)
  assert.equal(done.segments, 3)
  assert.ok(segments[1].at - segments[0].at >= 100, '片段应在识别过程中逐段输出，而不是结束时一次性吐出')
  const stderrText = stderrChunks.join('')
  assert.match(stderrText, /fetch audio/)
  assert.match(stderrText, /transcription done: 3 segments/)

  // Node 包装层收到完整最终结果和顺序一致的 onSegment 回调。
  const config = resolveConfig({ dataDir: join(base, 'data'), libraryDir: join(base, '库'), transcription: 'auto', transcriptionLanguage: 'zh' })
  const transcriber = createLocalTranscriber({ rootDir: base, config, python, scriptPath: script, log: () => {} })
  const seen = []
  const startedAt = Date.now()
  const result = await transcriber({ bvid: 'BVSTREAM', page: 1, url: 'https://www.bilibili.com/video/BVSTREAM/?p=1' }, {
    onSegment: (seg) => seen.push({ ...seg, at: Date.now() }),
  })
  const finishedAt = Date.now()
  assert.equal(result.length, 3)
  assert.match(result[1].text, /依赖数组决定执行时机/)
  assert.equal(seen.length, 3)
  assert.deepEqual(seen.map((s) => s.text), result.map((s) => s.text))
  assert.ok(seen[0].at < finishedAt - 200, '第一段回调应早于整个转写结束')
  assert.ok(finishedAt - startedAt >= 300, '转写脚本应逐段延迟产出，用于验证真实流式消费')
})

test('流式协议解析：乱序补齐、去重、坏行忽略、最后半行与 stderr 噪声', async (t) => {
  const base = tempRoot('stream-edge')
  t.after(() => removeTemp(base))
  installFakeLocalRuntime(base)
  const python = findPython()
  const script = join(base, 'edge-asr.py')
  writeFileSync(script, [
    'import json, sys, time',
    'snap = json.load(open(sys.argv[1], encoding="utf-8"))',
    'out = sys.argv[2]',
    'mode = snap.get("mode")',
    'def emit(obj, newline=True):',
    '    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + ("\\n" if newline else ""))',
    '    sys.stdout.flush()',
    'if mode == "ordered":',
    '    sys.stderr.write("noisy stderr line\\n" * 400)',
    '    sys.stderr.flush()',
    '    emit({"type":"segment","index":2,"fromMs":2000,"toMs":3000,"text":"第二段","origin":"asr"})',
    '    sys.stdout.write("not a json line\\n"); sys.stdout.flush()',
    '    emit({"type":"segment","index":1,"fromMs":0,"toMs":1000,"text":"第一段","origin":"asr"})',
    '    emit({"type":"segment","index":2,"fromMs":2000,"toMs":3000,"text":"第二段","origin":"asr"})',
    '    emit({"type":"segment","index":3,"fromMs":4000,"toMs":5000,"text":"第三段","origin":"asr"}, newline=False)',
    '    sys.exit(0)',
    'if mode == "failmid":',
    '    emit({"type":"segment","index":1,"fromMs":0,"toMs":1000,"text":"已识别一段","origin":"asr"})',
    '    time.sleep(0.05)',
    '    json.dump({"ok":False,"segments":[],"error":"转写中途失败：音频结束","code":"transcription_failed"}, open(out,"w",encoding="utf-8"), ensure_ascii=False)',
    '    sys.exit(1)',
    'if mode == "huge-line":',
    '    sys.stdout.write("x" * 5000 + "\\n"); sys.stdout.flush()',
    '    time.sleep(2)',
    'if mode == "huge-total":',
    '    for i in range(1, 40):',
    '        emit({"type":"segment","index":i,"fromMs":i*1000,"toMs":i*1000+500,"text":"第%d段讲解内容比较长用于测试输出上限保护"%i,"origin":"asr"})',
    '    time.sleep(2)',
    'if mode == "many-segments":',
    '    for i in range(1, 6):',
    '        emit({"type":"segment","index":i,"fromMs":i*1000,"toMs":i*1000+500,"text":"片段%d"%i,"origin":"asr"})',
    '    json.dump({"ok":True,"segments":[]}, open(out,"w",encoding="utf-8"))',
    '    sys.exit(0)',
    'if mode == "slow":',
    '    emit({"type":"segment","index":1,"fromMs":0,"toMs":1000,"text":"慢速片段","origin":"asr"})',
    '    time.sleep(5)',
    'if mode == "stream-error":',
    '    emit({"type":"segment","index":1,"fromMs":0,"toMs":1000,"text":"先出来一段","origin":"asr"})',
    '    emit({"type":"error","ok":False,"error":"模型加载失败：缺少本地缓存","code":"transcription_failed"})',
    '    sys.exit(1)',
    'if mode == "empty-out":',
    '    sys.exit(0)',
  ].join('\n'), 'utf8')
  const config = resolveConfig({ dataDir: join(base, 'data'), libraryDir: join(base, '库'), transcription: 'auto' })
  const make = (limits = {}) => createLocalTranscriber({ rootDir: base, config, python, scriptPath: script, log: () => {}, limits })

  // 乱序先到会暂存，等缺号到达后按顺序交出；重复段不会重复回调；坏行被忽略；无换行的最后一行在退出时被读取。
  const ordered = []
  const result = await make()({ mode: 'ordered' }, { onSegment: (seg) => ordered.push(seg.text) })
  assert.deepEqual(ordered, ['第一段', '第二段', '第三段'], '段应按序号顺序、各出现一次')
  assert.deepEqual(result.map((s) => s.text), ['第一段', '第二段', '第三段'])
  assert.deepEqual(result.map((s) => s.fromMs), [0, 2000, 4000])

  // 中途失败：已经收到的段不会冒充完整结果，必须抛出可重试错误。
  const partial = []
  await assert.rejects(() => make()({ mode: 'failmid' }, { onSegment: (seg) => partial.push(seg.text) }), /本地语音转写失败：转写中途失败：音频结束/)
  assert.deepEqual(partial, ['已识别一段'], '失败前已经流式收到的内容不应丢失回调，但也不会被当作成功结果')

  await assert.rejects(() => make({ maxLineBytes: 400 })({ mode: 'huge-line' }), /单行事件过长/)
  await assert.rejects(() => make({ maxStdoutBytes: 1200 })({ mode: 'huge-total' }), /输出超过上限/)
  await assert.rejects(() => make({ maxSegments: 3 })({ mode: 'many-segments' }), /片段数量超过上限/)
  await assert.rejects(() => make()({ mode: 'slow' }, { timeoutMs: 300 }), /本地转写超时/)
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 150)
  await assert.rejects(() => make()({ mode: 'slow' }, { signal: controller.signal, timeoutMs: 10000 }), /本地转写已取消/)
  await assert.rejects(() => make()({ mode: 'empty-out' }), /本地语音转写失败/)
  const beforeStreamError = []
  await assert.rejects(() => make()({ mode: 'stream-error' }, { onSegment: (seg) => beforeStreamError.push(seg.text) }), /本地语音转写失败：模型加载失败：缺少本地缓存/)
  assert.deepEqual(beforeStreamError, ['先出来一段'])
})

test('SegmentCollector 乱序补齐、去重与结束时冲刷', () => {
  const seen = []
  const collector = new SegmentCollector({ onSegment: (seg) => seen.push(seg.text) })
  collector.push({ index: 3, fromMs: 3000, toMs: 4000, text: '第三段' })
  collector.push({ index: 1, fromMs: 1000, toMs: 2000, text: '第一段' })
  assert.deepEqual(seen, ['第一段'], '缺少第二段时不能跳过序号提前发出第三段')
  collector.push({ index: 2, fromMs: 2000, toMs: 3000, text: '第二段' })
  collector.push({ index: 2, fromMs: 2000, toMs: 3000, text: '第二段' })
  collector.push({ index: 1, fromMs: 1000, toMs: 2000, text: '第一段' })
  assert.deepEqual(seen, ['第一段', '第二段', '第三段'])
  collector.push({ index: 5, fromMs: 5000, toMs: 6000, text: '第五段' })
  assert.deepEqual(seen, ['第一段', '第二段', '第三段'], '缺口未补齐时结束前暂不发出')
  collector.flushAll()
  assert.deepEqual(seen, ['第一段', '第二段', '第三段', '第五段'])
  assert.deepEqual(collector.segments().map((s) => s.text), ['第一段', '第二段', '第三段', '第五段'])
})

test('无字幕识别进行中先出现增量草稿与实时状态，识别完成后才进入终版', async (t) => {
  const bili = fakeBiliWith({
    BV7TEST: {
      bvid: 'BV7TEST', aid: 707, title: 'React Hooks 实时整理', desc: '本节从零讲解 React Hooks 的状态复用和依赖数组。', owner: '王老师',
      pages: [{ cid: '7701', page: 1, part: '基础', durationSec: 300 }], sub: [],
    },
  })
  const analyzer = makeStreamingAnalyzer()
  const env = await makeService({
    bili, analyzer,
    configExtra: {
      incrementalBatchChars: 20, incrementalBatchSegments: 2, incrementalMinIntervalMs: 0,
      incrementalDrainTimeoutMs: 2000,
    },
  })
  t.after(() => { env.service.stop(); env.store.close(); removeTemp(env.base) })
  const snapshots = []
  env.service.onLive = (live) => snapshots.push(JSON.parse(JSON.stringify(live)))
  const segments = makeAsrSegments(4)
  const asrState = { done: false, emitted: [] }
  let releaseAsr
  const gate = new Promise((resolve) => { releaseAsr = resolve })
  env.service.transcriber = async (snapshot, options = {}) => {
    assert.equal(typeof options.onSegment, 'function', '服务必须向转写器传入逐段回调')
    for (let i = 0; i < segments.length; i++) {
      asrState.emitted.push(segments[i].text)
      options.onSegment({ ...segments[i] })
      if (i === 1) await gate
    }
    asrState.done = true
    return segments
  }
  const accepted = await env.service.acceptSignal({ url: 'https://www.bilibili.com/video/BV7TEST/?p=1' })
  assert.equal(accepted.status, 'queued')
  const tickPromise = env.service.tick()
  await waitFor(() => env.service.liveDraft?.parts?.some((p) => p.text && p.status === 'draft'), { label: '第一段增量草稿' })

  assert.equal(asrState.done, false, '增量草稿出现时音频识别必须仍在进行')
  assert.equal(env.store.getNote(accepted.videoId), null, '识别未结束时不能提前落盘终版')
  assert.equal(env.store.getJob(accepted.videoId).state, 'processing')
  assert.equal(analyzer.state.analyzeCalls.length, 0)
  const live = env.service.liveDraft
  assert.equal(live.status === 'draft' || live.status === 'streaming' || live.status === 'listening' || live.status === 'preparing', true)
  assert.equal(live.parts[0].source, 'incremental')
  assert.equal(live.parts[0].startMs, 0)
  assert.equal(live.parts[0].endMs, 16000)
  assert.match(live.parts[0].text, /实时草稿|随堂草稿/)
  assert.ok(live.revision >= 3, '开始、进度与草稿增量都应留给页面可观察到的新 revision')
  assert.ok(live.asrSegments >= 2)
  assert.ok(live.asrTimeMs >= 16000)
  const revisions = snapshots.map((s) => s.revision)
  for (let i = 1; i < revisions.length; i++) assert.ok(revisions[i] > revisions[i - 1], 'liveDraft revision 必须严格单调递增')
  assert.ok(snapshots.every((s) => s.videoId === accepted.videoId))

  releaseAsr()
  await tickPromise
  const job = env.store.getJob(accepted.videoId)
  assert.equal(job.state, 'done')
  assert.equal(analyzer.state.draftCalls.length >= 1, true)
  assert.equal(analyzer.state.analyzeCalls.length, 1)
  assert.ok(analyzer.state.analyzeCalls[0].preDraftText.includes('【实时草稿 1】'), '终版整理应复用已经生成的增量草稿作为上下文')
  assert.ok(analyzer.state.analyzeCalls[0].preDraftText.includes(live.parts[0].text.split('\n')[0]))
  const stored = env.store.getNote(accepted.videoId)
  assert.ok(stored, '最终笔记必须写入数据库')
  assert.equal(stored.note.finalVersion, true)
  assert.equal(stored.evidence.filter((e) => e.kind === 'transcript').length, 4)
  assert.equal(env.service.liveDraft.status, 'revised')
  assert.equal(env.service.liveDraft.parts.some((p) => p.source === 'incremental'), true)
  // 增量草稿只存在于 liveDraft，不是正式笔记的一部分。
  assert.ok(!JSON.stringify(stored.note).includes('【实时草稿'))
})

test('增量草稿按批次触发、按时间顺序不丢不重、同一时间只有一个总结请求', async (t) => {
  const bili = fakeBiliWith({
    BV8TEST: {
      bvid: 'BV8TEST', aid: 808, title: 'React Hooks 批量整理', desc: '这一节用多个片段讲解 React Hooks 与依赖数组。', owner: '王老师',
      pages: [{ cid: '8801', page: 1, part: '基础', durationSec: 300 }], sub: [],
    },
  })
  const analyzer = makeStreamingAnalyzer({
    draftImpl: async ({ segments, callIndex }) => {
      await sleep(20)
      return `主题：第 ${callIndex} 批\n视频要点：\n- ${segments.map((s) => s.text).join('；')}`
    },
  })
  const env = await makeService({
    bili, analyzer,
    configExtra: {
      incrementalBatchChars: 20, incrementalBatchSegments: 2, incrementalMinIntervalMs: 0,
      incrementalMaxCalls: 20, incrementalDrainTimeoutMs: 3000,
    },
  })
  t.after(() => { env.service.stop(); env.store.close(); removeTemp(env.base) })
  const segments = makeAsrSegments(10)
  env.service.transcriber = async (snapshot, options = {}) => {
    for (const seg of segments) options.onSegment({ ...seg })
    await sleep(40)
    return segments
  }
  const accepted = await env.service.acceptSignal({ url: 'https://www.bilibili.com/video/BV8TEST/?p=1' })
  await env.service.tick()
  assert.equal(env.store.getJob(accepted.videoId).state, 'done')
  assert.equal(analyzer.state.maxInflight, 1, '同一时间只能有一个增量总结请求在飞行')
  assert.ok(analyzer.state.draftCalls.length >= 1 && analyzer.state.draftCalls.length <= 5, `批量触发次数应受控，实际 ${analyzer.state.draftCalls.length}`)
  const flattened = analyzer.state.draftCalls.flatMap((c) => c.segments)
  assert.deepEqual(flattened.map((s) => s.text), segments.map((s) => s.text), '所有已识别片段必须按顺序各进入一次草稿批次')
  for (const call of analyzer.state.draftCalls) {
    const starts = call.segments.map((s) => s.fromMs)
    assert.deepEqual(starts, [...starts].sort((a, b) => a - b), '同一批片段按开始时间升序')
  }
  assert.equal(analyzer.state.draftCalls[0].previousDraft, '')
  if (analyzer.state.draftCalls.length > 1) {
    assert.match(analyzer.state.draftCalls[1].previousDraft, /主题：第 1 批/, '后一批草稿要携带上一段草稿用于衔接和修正')
  }
  const live = env.service.liveDraft
  const incrementalParts = live.parts.filter((p) => p.source === 'incremental')
  assert.equal(incrementalParts.length, analyzer.state.draftCalls.length)
  assert.deepEqual(incrementalParts.map((p) => p.index), incrementalParts.map((_, i) => i))
  assert.ok(incrementalParts[0].startMs <= incrementalParts.at(-1).startMs, '草稿 part 顺序与讲解时间段一致')
  assert.equal(env.service.liveDraft.status, 'revised')
  const stored = env.store.getNote(accepted.videoId)
  assert.equal(stored.evidence.filter((e) => e.kind === 'transcript').length, 10)
})

test('增量草稿超过调用上限后停止调度，但完整讲解仍进入终版', async (t) => {
  const bili = fakeBiliWith({
    BV9TEST: {
      bvid: 'BV9TEST', aid: 909, title: 'React Hooks 调用上限', desc: '这一节介绍 Hooks 调用次数上限时的行为和终版处理。', owner: '王老师',
      pages: [{ cid: '9901', page: 1, part: '基础', durationSec: 300 }], sub: [],
    },
  })
  const analyzer = makeStreamingAnalyzer({ draftImpl: async ({ segments }) => `主题：草稿\n视频要点：\n- ${segments.map((s) => s.text).join('；')}` })
  const env = await makeService({
    bili, analyzer,
    configExtra: {
      incrementalBatchChars: 5, incrementalBatchSegments: 1, incrementalMinIntervalMs: 0,
      incrementalMaxCalls: 2, incrementalDrainTimeoutMs: 2000,
    },
  })
  t.after(() => { env.service.stop(); env.store.close(); removeTemp(env.base) })
  const segments = makeAsrSegments(8)
  env.service.transcriber = async (snapshot, options = {}) => {
    for (const seg of segments) {
      options.onSegment({ ...seg })
      await sleep(5)
    }
    return segments
  }
  const accepted = await env.service.acceptSignal({ url: 'https://www.bilibili.com/video/BV9TEST/?p=1' })
  await env.service.tick()
  assert.equal(env.store.getJob(accepted.videoId).state, 'done')
  assert.equal(analyzer.state.draftCalls.length, 2, '超过 incrementalMaxCalls 后不再发起模型请求')
  assert.equal(env.store.getNote(accepted.videoId).evidence.filter((e) => e.kind === 'transcript').length, 8)
})

test('增量草稿模型失败不阻断音频识别与最终笔记，失败片段不会被标成终版', async (t) => {
  const bili = fakeBiliWith({
    BVATEST: {
      bvid: 'BVATEST', aid: 1001, title: 'React Hooks 增量失败降级', desc: '这一节讲解 Hook 状态复用以及遇到草稿失败时的终版处理流程。', owner: '王老师',
      pages: [{ cid: '10001', page: 1, part: '基础', durationSec: 300 }], sub: [],
    },
  })
  const analyzer = makeStreamingAnalyzer({
    draftImpl: async ({ segments, callIndex }) => {
      if (callIndex === 1) throw new Error('模型暂时不可用')
      return `主题：恢复后的草稿\n视频要点：\n- ${segments.map((s) => s.text).join('；')}`
    },
  })
  const env = await makeService({
    bili, analyzer,
    configExtra: {
      incrementalBatchChars: 10, incrementalBatchSegments: 1, incrementalMinIntervalMs: 0,
      incrementalMaxCalls: 10, incrementalDrainTimeoutMs: 2000,
    },
  })
  t.after(() => { env.service.stop(); env.store.close(); removeTemp(env.base) })
  const segments = makeAsrSegments(3)
  env.service.transcriber = async (snapshot, options = {}) => {
    for (const seg of segments) {
      options.onSegment({ ...seg })
      await sleep(15)
    }
    return segments
  }
  const accepted = await env.service.acceptSignal({ url: 'https://www.bilibili.com/video/BVATEST/?p=1' })
  await env.service.tick()
  assert.equal(env.store.getJob(accepted.videoId).state, 'done', '增量草稿失败不能阻断主任务')
  const stored = env.store.getNote(accepted.videoId)
  assert.ok(stored)
  assert.equal(stored.note.finalVersion, true)
  assert.equal(analyzer.state.draftCalls.length >= 2, true)
  assert.equal(env.service.liveDraft.status, 'revised')
  const parts = env.service.liveDraft.parts.filter((p) => p.source === 'incremental')
  assert.equal(parts[0].status, 'error')
  assert.match(parts[0].error, /模型暂时不可用/)
  assert.equal(parts.some((p) => p.status === 'draft'), true)
  assert.ok(!JSON.stringify(stored.note).includes('模型暂时不可用'))
})

test('音频识别中途失败仍按原有重试逻辑处理，不生成仅凭简介的终版', async (t) => {
  const bili = fakeBiliWith({
    BVBTEST: {
      bvid: 'BVBTEST', aid: 1101, title: 'React Hooks 识别中断重试', desc: '本节介绍 Hook 的状态复用，以及音频识别中断后重试的处理方式。', owner: '王老师',
      pages: [{ cid: '11001', page: 1, part: '基础', durationSec: 300 }], sub: [],
    },
  })
  const analyzer = makeStreamingAnalyzer()
  const env = await makeService({
    bili, analyzer,
    configExtra: {
      incrementalBatchChars: 10, incrementalBatchSegments: 2, incrementalMinIntervalMs: 0,
      incrementalDrainTimeoutMs: 2000,
    },
  })
  t.after(() => { env.service.stop(); env.store.close(); removeTemp(env.base) })
  let attempts = 0
  env.service.transcriber = async (snapshot, options = {}) => {
    attempts += 1
    if (attempts === 1) {
      const segments = makeAsrSegments(2)
      for (const seg of segments) options.onSegment({ ...seg })
      await sleep(30)
      throw new Error('转写中途连接中断')
    }
    return makeAsrSegments(2)
  }
  const accepted = await env.service.acceptSignal({ url: 'https://www.bilibili.com/video/BVBTEST/?p=1' })
  await env.service.tick()
  const job = env.store.getJob(accepted.videoId)
  assert.equal(job.state, 'retry', '中途失败应是可重试错误')
  assert.match(job.error, /没有公开字幕/)
  assert.match(job.error, /转写中途连接中断/)
  assert.equal(env.store.getNote(accepted.videoId), null, '不能留下仅凭简介的假终版')
  assert.equal(env.service.liveDraft.status, 'failed')
  assert.equal(analyzer.state.analyzeCalls.length, 0)
  assert.equal(analyzer.state.draftCalls.length >= 1, true, '失败前应确实产生过增量草稿')
  // 退避后重试成功，仍走完整终版流程。
  await sleep(10)
  await env.service.tick()
  assert.equal(env.store.getJob(accepted.videoId).state, 'done')
  assert.ok(env.store.getNote(accepted.videoId))
})

test('有公开字幕时走原有快速路径，不触发音频识别和增量草稿', async (t) => {
  const analyzer = makeStreamingAnalyzer()
  const env = await makeService({
    analyzer,
    configExtra: { incrementalBatchSegments: 1, incrementalBatchChars: 1, incrementalMinIntervalMs: 0 },
  })
  t.after(() => { env.service.stop(); env.store.close(); removeTemp(env.base) })
  let transcriberCalls = 0
  env.service.transcriber = async () => { transcriberCalls += 1; throw new Error('不应调用音频识别') }
  const accepted = await env.service.acceptSignal({ url: 'https://www.bilibili.com/video/BV1TEST/?p=1' })
  await env.service.tick()
  assert.equal(transcriberCalls, 0)
  assert.equal(analyzer.state.draftCalls.length, 0)
  assert.equal(env.store.getJob(accepted.videoId).state, 'done')
  assert.equal(analyzer.state.analyzeCalls.length, 1)
  assert.equal(analyzer.state.analyzeCalls[0].preDraftText, '')
  const stored = env.store.getNote(accepted.videoId)
  assert.equal(stored.evidence.some((e) => e.kind === 'transcript' && e.origin === 'subtitle'), true)
})

test('LlmAnalyzer 增量草稿提示与终版复用 preDraftText，不再重复全量流式草稿调用', async () => {
  const config = resolveConfig({ dataDir: 'data', libraryDir: '课程库', transcriptChunkChars: 8000, maxTranscriptChunks: 8 })
  const analyzer = new LlmAnalyzer({}, config)
  let captured = null
  analyzer.complete = async ({ system, prompt, onDelta }) => {
    captured = { system, prompt }
    const pieces = ['主题：Hook 与依赖数组\n视频要点：\n- Hook 让函数组件复用状态逻辑。（00:12）', '\n拓展讲解（非讲师原话）：\n把 Hook 想成把状态装进组件小盒子。']
    for (const piece of pieces) onDelta?.(piece)
    return pieces.join('')
  }
  const deltas = []
  const streamed = await analyzer.incrementalDraft({
    video: { title: 'React Hooks 实战', part: '基础' },
    segments: [{ fromMs: 12000, toMs: 18000, text: 'Hook 让函数组件复用状态逻辑。', origin: 'asr' }],
    previousDraft: '主题：状态\n视频要点：\n- 组件有自己的状态。',
    onDelta: (delta) => deltas.push(delta),
  })
  assert.match(captured.system, /随堂笔记助手/)
  assert.match(captured.prompt, /只总结目前已经出现的讲解/)
  assert.match(captured.prompt, /不预告、不展开后文/)
  assert.match(captured.prompt, /修正：/)
  assert.match(captured.prompt, /此前草稿（只用于衔接和修正/, '增量草稿要带上一段草稿用于衔接/修正')
  assert.match(captured.prompt, /组件有自己的状态/)
  assert.match(captured.prompt, /\[0:12\] Hook 让函数组件复用状态逻辑/)
  assert.match(captured.prompt, /React Hooks 实战 · 基础/)
  assert.match(streamed, /Hook 与依赖数组/)
  assert.equal(deltas.join(''), streamed)

  const snapshot = {
    desc: '用实际代码解释 Hook 为什么能复用状态逻辑。',
    subtitles: [
      { fromMs: 12000, toMs: 18000, text: 'Hook 让函数组件复用状态逻辑。' },
      { fromMs: 60000, toMs: 66000, text: '依赖数组决定 effect 何时重新执行。' },
    ],
    danmaku: [], comments: [], availability: { transcript: true, danmaku: true, comments: true },
  }
  const evidence = buildEvidence(snapshot)
  let makeNotePrompt = ''
  analyzer.complete = async ({ prompt }) => {
    makeNotePrompt = prompt
    return JSON.stringify({
      summary: '本课解释 Hook 的状态复用以及与依赖数组的关系。',
      takeaways: ['Hook 复用状态逻辑', '依赖数组控制 effect 执行时机'],
      keywords: ['Hook', '依赖数组'],
      sections: [{
        title: 'Hook 与状态复用',
        points: [{ text: 'Hook 让函数组件复用状态逻辑。', evidenceIds: ['T1'] }],
        extensions: [{ title: '把状态装进组件的小盒子', body: '结合视频里的状态复用，可以把 Hook 想成把状态装进组件的小盒子。', evidenceIds: ['T1'] }],
      }],
      pitfalls: [], audienceInsights: [], reviewQuestions: [{ question: 'Hook 作用？', answer: '复用状态逻辑。' }],
    })
  }
  let extraStreamCalls = 0
  analyzer.streamDrafts = async () => { extraStreamCalls += 1; throw new Error('已有增量草稿时不应再全量流式草稿') }
  const events = []
  const preDraftText = '【实时草稿 1】\n主题：Hook\n视频要点：\n- Hook 复用状态逻辑。'
  const result = await analyzer.analyze({
    video: { id: 'BVX:1', title: 'React Hooks 实战' },
    snapshot, evidence, classification: { subjectLabel: '前端开发', keywords: [] },
    preDraftText,
    onLive: (event) => events.push(event),
  })
  assert.equal(extraStreamCalls, 0, '复用增量草稿后不应再次调用全量 streamDrafts')
  assert.equal(events.some((e) => e.type === 'finalizing'), true)
  assert.match(makeNotePrompt, /实时草稿 1/)
  assert.match(makeNotePrompt, /只是待校正的初稿，不是证据/)
  assert.equal(result.note.sections[0].points[0].evidenceIds[0], 'T1')
  assert.equal(result.note.finalVersion, undefined, 'analyzer 只产出笔记，不自行标记终版字段')

  // 没有预生成草稿时必须保持原有行为：走 streamDrafts 并把草稿交给终版复核。
  let strippedCalls = 0
  analyzer.streamDrafts = async () => { strippedCalls += 1; return '【实时草稿 1】\n主题：原流式草稿' }
  await analyzer.analyze({
    video: { id: 'BVX:1', title: 'React Hooks 实战' },
    snapshot, evidence, classification: { subjectLabel: '前端开发', keywords: [] },
    onLive: () => {},
  })
  assert.equal(strippedCalls, 1)
  assert.match(makeNotePrompt, /原流式草稿/)
})

test('独立后台 state 与 SSE 实时返回进行中的增量草稿，结束后只保留终版', async (t) => {
  const base = tempRoot('stream-daemon')
  t.after(() => removeTemp(base))
  const port = await freePort()
  const daemon = new CourseTraceDaemon({
    dataDir: join(base, 'data'), libraryDir: join(base, '库'), appPort: port,
    observationEnabled: false, transcription: 'off', vision: 'off', verification: 'off',
    incrementalBatchChars: 10, incrementalBatchSegments: 2, incrementalMinIntervalMs: 0,
    incrementalDrainTimeoutMs: 2000,
  })
  t.after(async () => {
    try { await daemon.stop() } catch { /* ignore */ }
  })
  const bili = fakeBiliWith({
    BVCTEST: {
      bvid: 'BVCTEST', aid: 1201, title: 'React Hooks 后台流式草稿', desc: '这一节在后台任务中流式整理 Hook 的增量草稿并最终核对。', owner: '王老师',
      pages: [{ cid: '12001', page: 1, part: '基础', durationSec: 300 }], sub: [],
    },
  })
  const analyzer = makeStreamingAnalyzer()
  daemon.bili = bili
  daemon.service.bili = bili
  daemon.analyzer = analyzer
  daemon.service.analyzer = analyzer
  let releaseAsr
  const gate = new Promise((resolve) => { releaseAsr = resolve })
  const segments = makeAsrSegments(4)
  daemon.service.transcriber = async (snapshot, options = {}) => {
    for (let i = 0; i < segments.length; i++) {
      options.onSegment({ ...segments[i] })
      if (i === 1) await gate
    }
    return segments
  }
  const { url } = await daemon.start()
  daemon.store.paused = true // 阻止 worker 定时器自动启动，测试里手动推进
  const accepted = await daemon.service.acceptSignal({ url: 'https://www.bilibili.com/video/BVCTEST/?p=1' })
  assert.equal(accepted.status, 'queued')
  const processPromise = daemon.service._process(accepted.videoId)
  await waitFor(() => daemon.service.liveDraft?.parts?.some((p) => p.text && p.status === 'draft'), { label: '后台增量草稿' })

  const state = await (await fetch(url + '/api/state')).json()
  assert.equal(state.live.videoId, accepted.videoId)
  assert.equal(state.live.parts[0].source, 'incremental')
  assert.match(state.live.parts[0].text, /随堂草稿/)
  assert.equal(state.progress.stage, 'transcribing')
  assert.equal(state.jobs[0].state, 'processing')
  assert.equal(state.stats.notes, 0)

  const controller = new AbortController()
  const sseRes = await fetch(url + '/api/events', { signal: controller.signal })
  const reader = sseRes.body.getReader()
  const decoder = new TextDecoder()
  let sseText = ''
  const deadline = Date.now() + 3000
  while (!sseText.includes('event: state') && Date.now() < deadline) {
    const { value, done } = await reader.read()
    if (done) break
    sseText += decoder.decode(value, { stream: true })
  }
  assert.match(sseText, /event: state/)
  const stateBlock = sseText.slice(sseText.indexOf('event: state'))
  const dataStart = stateBlock.indexOf('data: ') + 6
  const dataEnd = stateBlock.indexOf('\n\n', dataStart)
  const firstData = JSON.parse(stateBlock.slice(dataStart, dataEnd))
  assert.equal(firstData.live.videoId, accepted.videoId)
  assert.match(firstData.live.parts[0].text, /随堂草稿/)
  controller.abort()
  try { await reader.cancel() } catch { /* ignore */ }

  releaseAsr()
  await processPromise
  const doneState = await (await fetch(url + '/api/state')).json()
  assert.equal(doneState.jobs.find((j) => j.videoId === accepted.videoId).state, 'done')
  assert.equal(doneState.stats.notes, 1)
  assert.equal(doneState.live.status, 'revised')
  assert.equal(doneState.progress.stage, 'completed')
  const stored = daemon.store.getNote(accepted.videoId)
  assert.equal(stored.note.finalVersion, true)
  assert.equal(stored.evidence.filter((e) => e.kind === 'transcript').length, 4)
})
