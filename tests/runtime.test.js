import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { CourseTraceDaemon } from '../lib/daemon.js'
import { RuntimeSettings, ProviderSettings } from '../lib/runtime-settings.js'
import { WindowsSecretStore } from '../lib/secrets.js'
import { TraceStore } from '../lib/db.js'
import { HttpChatAnalyzer } from '../lib/http-analyzer.js'
import { tempRoot, removeTemp, FakeBili } from './helpers.js'

const HEADERS = { 'Content-Type': 'application/json', 'X-CourseTrace': '1' }

async function freePort() {
  const server = createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  return port
}

async function fakeModel(port) {
  const server = createServer(async (req, res) => {
    for await (const _ of req) { /* consume */ }
    if (req.url.endsWith('/chat/completions')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }))
    } else {
      res.writeHead(404); res.end()
    }
  })
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve))
  return server
}

test('运行设置校验并在数据库持久化，开关映射到观察暂停', () => {
  const base = tempRoot('settings')
  const store = new TraceStore(join(base, 'coursetrace.db'))
  try {
    const settings = new RuntimeSettings(store, { pollIntervalMs: 10000, stablePolls: 2 })
    assert.equal(settings.get().enabled, true)
    settings.patch({ pollIntervalMs: 5000, stablePolls: 3, enabled: false })
    assert.equal(store.paused, true)
    assert.deepEqual(settings.get(), { enabled: false, pollIntervalMs: 5000, stablePolls: 3 })
    assert.throws(() => settings.patch({ pollIntervalMs: 2999 }), /3000 到 3600000/)
    assert.throws(() => settings.patch({ stablePolls: 8 }), /1 到 5/)
    assert.throws(() => settings.patch({ unknown: 1 }), /未知设置项/)
    settings.patch({ enabled: true })
    assert.equal(store.paused, false)
  } finally { store.close(); removeTemp(base) }
})

test('百炼 qwen3.5+ 的结构化整理关闭思考模式，其他兼容端点不加专有字段', async () => {
  const make = (baseUrl, model) => {
    let sent = null
    const analyzer = new HttpChatAnalyzer({ maxTokens: 100 }, { baseUrl, model, timeoutMs: 1000 }, 'test-key', {
      fetchImpl: async (_url, options) => {
        sent = JSON.parse(options.body)
        return new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      },
    })
    return { analyzer, sent: () => sent }
  }
  const bailian = make('https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen3.8-flash')
  assert.equal(await bailian.analyzer.complete({ system: 's', prompt: 'p', maxTokens: 20 }), 'OK')
  assert.equal(bailian.sent().enable_thinking, false)
  const other = make('https://api.example.com/v1', 'qwen3.8-flash')
  await other.analyzer.complete({ system: 's', prompt: 'p', maxTokens: 20 })
  assert.equal('enable_thinking' in other.sent(), false)
})

test('模型流式响应逐块回调，页面能拿到未完成的实时文本', async () => {
  const encoder = new TextEncoder()
  const body = new ReadableStream({ start(controller) {
    controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"主题：Hooks"}}]}\n\n'))
    controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"\\n拓展：结合状态复用"}}]}\n\n'))
    controller.enqueue(encoder.encode('data: [DONE]\n\n'))
    controller.close()
  } })
  const analyzer = new HttpChatAnalyzer({ maxTokens: 100 }, { baseUrl: 'https://example.test/v1', model: 'fake-model', timeoutMs: 1000 }, 'test-key', {
    fetchImpl: async () => new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
  })
  const deltas = []
  const text = await analyzer.complete({ system: 's', prompt: 'p', onDelta: (delta) => deltas.push(delta) })
  assert.equal(deltas.join(''), text)
  assert.equal(text, '主题：Hooks\n拓展：结合状态复用')
  assert.deepEqual(deltas, ['主题：Hooks', '\n拓展：结合状态复用'])
})

test('独立后台：设置立即重排，SSE 推送状态，模型 Key 加密且不回显', async (t) => {
  const base = tempRoot('daemon')
  const port = await freePort()
  const llmPort = await freePort()
  const llm = await fakeModel(llmPort)
  const daemon = new CourseTraceDaemon({ dataDir: join(base, 'data'), libraryDir: join(base, '库'), appPort: port, observationEnabled: false, transcription: 'off' })
  assert.equal(readFileSync(join(base, 'data', 'foreground.ps1'), 'utf8').charCodeAt(0), 0xFEFF, '窗口探针必须以带 BOM 的 UTF-8 写入，Windows PowerShell 5.1 才能正确读取中文进程名')
  t.after(async () => {
    try { await daemon.stop() } catch { /* ignore */ }
    await new Promise((resolve) => llm.close(resolve))
    removeTemp(base)
  })
  const { url } = await daemon.start()
  let state = await (await fetch(url + '/api/state')).json()
  assert.equal(state.settings.enabled, true)
  assert.equal(state.provider.ready, false)
  const nextState = await (await fetch(url + '/api/state')).json()
  assert.ok(nextState.stateRevision > state.stateRevision, '状态版本应随每次新快照递增，便于页面丢弃晚到的旧响应')
  assert.equal(typeof nextState.serverTime, 'number')
  const unauthorized = await fetch(url + '/api/settings', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{"enabled":false}' })
  assert.equal(unauthorized.status, 403)

  const controller = new AbortController()
  const sse = await fetch(url + '/api/events', { signal: controller.signal })
  const reader = sse.body.getReader()
  const first = new TextDecoder().decode((await reader.read()).value)
  assert.match(first, /^retry: 2000/m)
  assert.match(first, /event: state/)
  assert.match(first, /"settings"/)

  let res = await fetch(url + '/api/settings', { method: 'PATCH', headers: HEADERS, body: JSON.stringify({ pollIntervalMs: 3000, enabled: false }) })
  state = await res.json()
  assert.equal(state.settings.pollIntervalMs, 3000)
  assert.equal(state.observer.nextPollAt, null)
  assert.equal(state.observer.lastResult.kind, 'paused')
  res = await fetch(url + '/api/settings', { method: 'PATCH', headers: HEADERS, body: JSON.stringify({ pollIntervalMs: 100 }) })
  assert.equal(res.status, 400)
  res = await fetch(url + '/api/poll', { method: 'POST', headers: HEADERS, body: '{}' })
  assert.equal(res.status, 409)
  await fetch(url + '/api/settings', { method: 'PATCH', headers: HEADERS, body: JSON.stringify({ enabled: true }) })

  res = await fetch(url + '/api/provider', { method: 'PUT', headers: HEADERS, body: JSON.stringify({ baseUrl: `http://127.0.0.1:${llmPort}/v1`, model: 'test-model', apiKey: 'sk-test-super-secret-9876' }) })
  assert.equal(res.status, 200)
  state = await (await fetch(url + '/api/state')).json()
  assert.equal(state.provider.ready, true)
  assert.equal(state.provider.configured, true)
  assert.equal(state.provider.hasKey, true)
  assert.equal(state.provider.apiKey, undefined)
  assert.ok(!JSON.stringify(state).includes('sk-test-super-secret-9876'))
  const encrypted = readFileSync(join(base, 'data', 'model-key.bin'), 'utf8')
  assert.ok(encrypted.length > 20)
  assert.ok(!encrypted.includes('sk-test-super-secret-9876'))
  res = await fetch(url + '/api/provider/test', { method: 'POST', headers: HEADERS, body: '{}' })
  assert.equal(res.status, 200)
  assert.equal((await res.json()).ok, true)
  // 半开连接不会可靠地暴露为断开；服务端主动发送命名心跳，页面才能发现“连接还在但状态早已停了”。
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const chunk = (timeoutMs) => Promise.race([
    reader.read().then((item) => item.done ? '' : new TextDecoder().decode(item.value)),
    wait(timeoutMs).then(() => null),
  ])
  let heartbeat = ''
  const until = Date.now() + 8000
  while (Date.now() < until && !heartbeat.includes('event: heartbeat')) {
    const next = await chunk(Math.max(1, until - Date.now()))
    if (next === null) break
    heartbeat += next
  }
  assert.match(heartbeat, /event: heartbeat\ndata: \{[^\n]*"at":\d+/, 'SSE 应定时发送页面可见的心跳事件')
  controller.abort()
})

test('脱离 DSH 的完整链路：API 模型 + 假 B 站资料 → Word → 实时笔记接口', async (t) => {
  const base = tempRoot('daemon-e2e')
  const port = await freePort()
  const llmPort = await freePort()
  const calls = []
  const model = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw || '{}')
    const prompt = body.messages?.find((m) => m.role === 'user')?.content || ''
    calls.push(prompt.slice(0, 30))
    let content
    if (prompt.includes('只回复 OK')) content = 'OK'
    else if (prompt.includes('判断当前视频是否属于')) content = JSON.stringify({ isCourse: true, subjectMode: 'new', subjectId: '', newSubjectName: '前端开发', keywords: ['React Hooks', '依赖数组'], reason: 'React 教程' })
    else content = JSON.stringify({
      summary: '本课讲解 React Hooks 的状态逻辑与依赖数组。',
      takeaways: ['Hook 让函数组件可以复用状态逻辑。', '依赖数组决定 effect 何时重新执行。'],
      keywords: ['React Hooks', '依赖数组'], sections: [{ title: 'Hooks 基础', points: [{ text: 'Hook 让组件复用状态逻辑。', evidenceIds: ['T1'] }], extensions: [{ title: '联系生命周期', text: '结合 Hook 的状态复用，可以联系组件生命周期理解。', advantages: ['让状态逻辑可以复用。'], howTo: ['把状态和副作用放进 Hook 再在组件中调用。'], example: '用 useTimer 封装计时逻辑。', evidenceIds: ['T1'] }] }],
      pitfalls: [], audienceInsights: [{ text: '观众在讨论依赖数组的作用。', evidenceIds: ['D1'] }],
      reviewQuestions: [{ question: '依赖数组决定什么？', answer: '决定 effect 何时重新执行。' }],
    })
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }))
  })
  await new Promise((resolve) => model.listen(llmPort, '127.0.0.1', resolve))
  const daemon = new CourseTraceDaemon({ dataDir: join(base, 'data'), libraryDir: join(base, '库'), appPort: port, observationEnabled: false, transcription: 'off' })
  const fakeBili = new FakeBili()
  daemon.bili = fakeBili
  daemon.service.bili = fakeBili
  t.after(async () => {
    try { await daemon.stop() } catch { /* ignore */ }
    await new Promise((resolve) => model.close(resolve))
    removeTemp(base)
  })
  const { url } = await daemon.start()
  let res = await fetch(url + '/api/provider', { method: 'PUT', headers: HEADERS, body: JSON.stringify({ baseUrl: `http://127.0.0.1:${llmPort}/v1`, model: 'fake-model', apiKey: 'sk-test-local-1234' }) })
  assert.equal(res.status, 200)
  res = await fetch(url + '/api/scan', { method: 'POST', headers: HEADERS, body: JSON.stringify({ url: 'https://www.bilibili.com/video/BV1TEST/?p=1' }) })
  const queued = await res.json()
  assert.equal(queued.status, 'queued')
  const videoId = queued.videoId
  let state
  for (let i = 0; i < 80; i++) {
    await new Promise((resolve) => setTimeout(resolve, 250))
    state = await (await fetch(url + '/api/state')).json()
    const job = state.jobs.find((j) => j.videoId === videoId)
    if (job?.state === 'done') break
    if (job?.state === 'failed') throw new Error('独立任务失败：' + job.error)
  }
  assert.equal(state.jobs.find((j) => j.videoId === videoId)?.state, 'done')
  assert.equal(state.stats.notes, 1)
  assert.equal(state.latestNoteId, videoId)
  assert.equal(state.jobs[0].sessionId, null, '独立后台不依赖 DSH 会话来生成笔记')
  assert.ok(calls.length >= 2)
  const note = await (await fetch(url + '/api/notes/' + encodeURIComponent(videoId))).json()
  assert.equal(note.subject.name, '前端开发')
  assert.equal(note.note.sections[0].points[0].citations[0].label, '视频 0:00')
  assert.ok(note.documentId)
  const sectionDoc = await fetch(url + '/api/notes/' + encodeURIComponent(videoId) + '/sections/0/download')
  assert.equal(sectionDoc.status, 200)
  assert.match(sectionDoc.headers.get('content-type'), /wordprocessingml/)
  assert.match(decodeURIComponent(sectionDoc.headers.get('content-disposition')), /前端开发-.*\.docx/)
  assert.ok((await sectionDoc.arrayBuffer()).byteLength > 1000)
  const doc = await fetch(url + '/api/documents/' + encodeURIComponent(note.documentId))
  assert.equal(doc.status, 200)
  assert.match(doc.headers.get('content-type'), /wordprocessingml/)
  assert.ok((await doc.arrayBuffer()).byteLength > 1000)
  assert.equal(daemon._document('video:不存在'), null)
  const wordPath = daemon._document(note.documentId).path
  const handbookPath = daemon._document(`handbook:${daemon.store.getNote(videoId).subjectId}`).path
  // 重新整理时页面也必须看到实时草稿：任务进入 processing，完成后标记终版修订。
  let sawReanalyzeProcessing = false
  const analyzeBeforeReanalyze = daemon.analyzer.analyze.bind(daemon.analyzer)
  daemon.analyzer.analyze = async (args) => {
    sawReanalyzeProcessing = daemon.store.getJob(videoId).state === 'processing'
    return analyzeBeforeReanalyze(args)
  }
  res = await fetch(url + '/api/reanalyze', { method: 'POST', headers: HEADERS, body: JSON.stringify({ videoId }) })
  assert.equal(res.status, 200)
  assert.equal(sawReanalyzeProcessing, true)
  state = await (await fetch(url + '/api/state')).json()
  assert.equal(state.live.status, 'revised')
  assert.ok(state.live.parts.length >= 1)
  assert.equal(state.jobs.find((j) => j.videoId === videoId).state, 'done')
  res = await fetch(url + '/api/notes/' + encodeURIComponent(videoId), { method: 'DELETE', headers: HEADERS, body: '{}' })
  assert.equal(res.status, 200)
  assert.equal((await res.json()).ok, true)
  state = await (await fetch(url + '/api/state')).json()
  assert.equal(state.stats.notes, 0)
  assert.equal(state.stats.subjects, 0)
  assert.equal(state.stats.videos, 0)
  assert.equal(existsSync(wordPath), false)
  assert.equal(existsSync(handbookPath), false)
  assert.equal(daemon.store.getSignal('bv:BV1TEST:1')?.status, 'deleted')
  assert.equal((await fetch(url + '/api/notes/' + encodeURIComponent(videoId))).status, 404)
  assert.equal((await fetch(url + '/api/notes/' + encodeURIComponent(videoId) + '/sections/0/download')).status, 404)
  // 删除后自动轮询保持静默；显式手动扫描才允许重新整理。
  daemon.analyzer = null
  daemon.service.analyzer = null
  res = await fetch(url + '/api/scan', { method: 'POST', headers: HEADERS, body: JSON.stringify({ url: 'https://www.bilibili.com/video/BV1TEST/?p=1' }) })
  assert.equal((await res.json()).status, 'queued')
})
