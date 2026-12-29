import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { TraceStore } from '../lib/db.js'
import { resolveConfig } from '../lib/config.js'
import { ForegroundObserver } from '../lib/observer.js'
import { observationKey } from '../lib/foreground.js'
import { tempRoot, removeTemp } from './helpers.js'

test('动态改间隔即时重排，稳定确认只接受一次，不产生重叠轮询', async (t) => {
  const base = tempRoot('observer')
  const config = resolveConfig({ dataDir: join(base, 'data'), libraryDir: join(base, '库'), observationEnabled: false, transcription: 'off' })
  const store = new TraceStore(join(config.dataDir, 'coursetrace.db'))
  let acceptCalls = 0
  const accepted = []
  const service = {
    setObservation() {},
    async acceptSignal(signal) {
      acceptCalls += 1
      accepted.push(signal)
      return { status: acceptCalls === 1 ? 'queued' : 'duplicate', videoId: 'BV1X:2' }
    },
  }
  let release
  let activePolls = 0
  const observer = new ForegroundObserver({
    service, store, config, pollForeground: async () => {
      activePolls += 1
      await new Promise((resolve) => { release = resolve })
      activePolls -= 1
      return { proc: 'chrome', title: 'React 入门_哔哩哔哩_bilibili', url: 'https://www.bilibili.com/video/BV1X/?p=2' }
    },
  })
  t.after(() => { observer.stop(); store.close(); removeTemp(base) })
  observer.stablePolls = 1
  observer.running = true
  observer.setIntervalMs(7000)
  const firstNext = observer.nextPollAt
  assert.ok(firstNext - Date.now() <= 7000 && firstNext - Date.now() > 6000)
  observer.setIntervalMs(3000)
  assert.ok(observer.nextPollAt - Date.now() <= 3000)
  const poll = observer.runOnce('manual')
  assert.equal(observer.polling, true)
  const busy = await observer.runOnce('manual')
  assert.equal(busy.status, 'busy')
  assert.equal(activePolls, 1)
  release()
  const result = await poll
  assert.equal(result.status, 'queued')
  assert.equal(acceptCalls, 1)
  assert.equal(accepted[0].bvid, 'BV1X')
  assert.equal(observer.current.stableCount, 1)
  assert.equal(observer.current.videoId, 'BV1X:2')
  assert.ok(observer.nextPollAt > Date.now() + 2500)
  store.paused = true
  observer.syncEnabled()
  assert.equal(observer.nextPollAt, null)
  assert.equal(observer.lastResult.kind, 'paused')
  store.paused = false
  observer.syncEnabled()
  assert.ok(observer.nextPollAt > Date.now())
  observer.stop()
})

test('非 B 站窗口不泄露标题，标题候选仍保持稳定确认', async (t) => {
  const base = tempRoot('observer2')
  const config = resolveConfig({ dataDir: join(base, 'data'), libraryDir: join(base, '库'), observationEnabled: false, transcription: 'off' })
  const store = new TraceStore(join(config.dataDir, 'coursetrace.db'))
  const calls = []
  const observer = new ForegroundObserver({
    service: { setObservation() {}, async acceptSignal() { calls.push('accept'); return { status: 'queued' } } },
    store, config, pollForeground: async () => ({ proc: 'chrome', title: '我的个人邮箱 - 收件箱', url: 'https://mail.example.com' }),
  })
  t.after(() => { observer.stop(); store.close(); removeTemp(base) })
  const result = await observer.runOnce('manual')
  assert.equal(result.status, 'not_bilibili')
  assert.equal(observer.snapshot().current.title, '')
  assert.equal(calls.length, 0)
})

test('睡眠或定时器丢失后，看门狗会自动补排下一次观察', async (t) => {
  const base = tempRoot('observer-watchdog')
  const config = resolveConfig({ dataDir: join(base, 'data'), libraryDir: join(base, '库'), observationEnabled: false, transcription: 'off' })
  const store = new TraceStore(join(config.dataDir, 'coursetrace.db'))
  let polls = 0
  const observer = new ForegroundObserver({
    service: { setObservation() {}, async acceptSignal() { return { status: 'ignored' } } },
    store, config,
    pollForeground: async () => {
      polls += 1
      return { proc: 'chrome', title: '不是课程的标签页', url: 'https://example.com' }
    },
  })
  t.after(() => { observer.stop(); store.close(); removeTemp(base) })
  observer.stablePolls = 1
  observer.running = true
  observer.setIntervalMs(60000)
  // 模拟系统恢复后下一次轮询既已过期、原定时器又没有回来的情况。
  observer._clearTimer()
  observer.nextPollAt = Date.now() - 20000
  assert.equal(observer.ensureAlive(), true)
  for (let i = 0; i < 100 && polls === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(polls, 1)
  assert.ok(observer.nextPollAt > Date.now() + 50000, '补排的观察完成后应继续按正常间隔调度')
  assert.equal(observer.ensureAlive(), false, '正常等待中的定时器不能被看门狗重复触发')
})

test('未确认的当前标题冷却后会重试，不会永久当作已识别', async (t) => {
  const base = tempRoot('observer-unresolved')
  const config = resolveConfig({ dataDir: join(base, 'data'), libraryDir: join(base, '库'), observationEnabled: false, transcription: 'off' })
  const store = new TraceStore(join(config.dataDir, 'coursetrace.db'))
  const title = '模拟信号怎么变成数字信号'
  const key = observationKey({ title })
  store.insertSignal({ key, status: 'unresolved', createdAt: Date.now() - 180000 })
  let calls = 0
  const observer = new ForegroundObserver({
    service: { setObservation() {}, async acceptSignal() { calls += 1; return { status: 'queued', videoId: 'BV1SIGNAL:1' } } },
    store, config,
    pollForeground: async () => ({ proc: '哔哩哔哩', title, url: '' }),
  })
  t.after(() => { observer.stop(); store.close(); removeTemp(base) })
  observer.stablePolls = 1
  const result = await observer.runOnce('manual')
  assert.equal(result.status, 'queued')
  assert.equal(calls, 1)
  assert.equal(observer.current.videoId, 'BV1SIGNAL:1')
})

test('已识别过的当前视频会关联其笔记，知识总结可跟随当前课程', async (t) => {
  const base = tempRoot('observer-current-note')
  const config = resolveConfig({ dataDir: join(base, 'data'), libraryDir: join(base, '库'), observationEnabled: false, transcription: 'off' })
  const store = new TraceStore(join(config.dataDir, 'coursetrace.db'))
  const title = '当前的模拟信号课程'
  const key = observationKey({ title })
  store.insertVideo({ id: 'BV1NOW:1', bvid: 'BV1NOW', cid: '1', title, status: 'delivered' })
  store.insertSignal({ key, status: 'queued', videoId: 'BV1NOW:1', createdAt: Date.now() })
  const observer = new ForegroundObserver({
    service: { setObservation() {}, async acceptSignal() { throw new Error('不应重新处理已有视频') } },
    store, config,
    pollForeground: async () => ({ proc: '哔哩哔哩', title, url: '' }),
  })
  t.after(() => { observer.stop(); store.close(); removeTemp(base) })
  observer.stablePolls = 1
  const result = await observer.runOnce('manual')
  assert.equal(result.status, 'already_known')
  assert.equal(observer.current.videoId, 'BV1NOW:1')
  assert.equal(observer.lastResult.message, '正在查看这个视频已有的笔记')
})

test('同一 BV 切到下一分 P 时会用新页码重新确认，不会沿用上一节的笔记', async (t) => {
  const base = tempRoot('observer-lesson')
  const config = resolveConfig({ dataDir: join(base, 'data'), libraryDir: join(base, '库'), observationEnabled: false, transcription: 'off' })
  const store = new TraceStore(join(config.dataDir, 'coursetrace.db'))
  const title = '《线性代数》教学视频 3.0版'
  // 第一节已经识别并完成后，第二节必须仍能进入稳定确认和接受流程。
  store.insertVideo({ id: 'BV1LESSON:1101', bvid: 'BV1LESSON', cid: '1101', page: 1, part: '1.1 行列式引入', title, status: 'delivered' })
  store.insertSignal({ key: 'bv:BV1LESSON:1', status: 'queued', videoId: 'BV1LESSON:1101', createdAt: Date.now() })
  let accepted = null
  const observer = new ForegroundObserver({
    service: {
      setObservation() {},
      async acceptSignal(signal) {
        accepted = signal
        return { status: 'queued', videoId: 'BV1LESSON:1102', page: 2, part: '1.2 n阶行列式' }
      },
    },
    store, config,
    pollForeground: async () => ({ proc: '哔哩哔哩', title, url: 'https://www.bilibili.com/video/BV1LESSON/?p=2', bvid: 'BV1LESSON', page: 2 }),
  })
  t.after(() => { observer.stop(); store.close(); removeTemp(base) })
  observer.stablePolls = 1
  const result = await observer.runOnce('manual')
  assert.equal(result.status, 'queued')
  assert.equal(accepted.page, 2)
  assert.equal(observer.current.page, 2)
  assert.equal(observer.current.part, '1.2 n阶行列式')
  assert.equal(observer.current.videoId, 'BV1LESSON:1102')
  assert.equal(observer.lastResult.kind, 'queued')
})
