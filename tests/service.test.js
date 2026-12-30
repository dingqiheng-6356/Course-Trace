import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { FakeBili, makeService, removeTemp, readDocxText } from './helpers.js'
import { parseBvUrl, titleSimilarity, cleanTitle } from '../lib/util.js'
import { FOREGROUND_PS1, observationKey, parseForeground, signalFromObservation, selectSignalFromObservation } from '../lib/foreground.js'
import { validateNote, buildEvidence } from '../lib/evidence.js'

test('B 站地址和分 P 身份解析、标题清洗与前台信号', () => {
  assert.deepEqual(parseBvUrl('https://www.bilibili.com/video/BV1AbCdEf/?p=3&spm=x'), { id: 'BV1AbCdEf', page: 3, url: 'https://www.bilibili.com/video/BV1AbCdEf/?p=3' })
  assert.equal(parseBvUrl('https://example.com/watch?v=1'), null)
  assert.equal(parseBvUrl('https://www.bilibili.com/read/cv123'), null)
  assert.equal(cleanTitle('React 入门_哔哩哔哩_bilibili - Microsoft Edge'), 'React 入门')
  assert.ok(titleSimilarity('React Hooks 实战', 'React Hooks 实战（完整版）') > 0.7)
  const parsed = parseForeground('TITLE=React 入门_哔哩哔哩_bilibili\nPROC=chrome\nURL=https://www.bilibili.com/video/BV1AbCdEf/?p=2\n')
  const sig = signalFromObservation(parsed, 4)
  assert.equal(sig.bvid, 'BV1AbCdEf')
  assert.equal(sig.page, 2)
  assert.equal(observationKey(sig), 'bv:BV1AbCdEf:2')
  assert.equal(signalFromObservation({ proc: 'chrome', title: 'React 入门_哔哩哔哩_bilibili', url: 'https://www.bilibili.com/' }, 4), null)
  const titleOnly = signalFromObservation({ proc: 'msedge', title: 'React 入门_哔哩哔哩_bilibili', url: '' }, 4)
  assert.equal(titleOnly.source, 'foreground-title')
  const client = signalFromObservation({ proc: '哔哩哔哩', title: '40 分钟速通《数据结构》', url: '' }, 4)
  assert.equal(client.source, 'bilibili-client-title')
  assert.equal(client.title, '40 分钟速通《数据结构》')
  assert.equal(signalFromObservation({ proc: '哔哩哔哩', title: '哔哩哔哩', url: '' }, 4), null)
  assert.equal(signalFromObservation({ proc: '哔哩哔哩', title: '哔哩哔哩 - 首页', url: '' }, 4), null)
  const withCandidates = parseForeground('TITLE=DeepSeek Harness\nPROC=DeepSeek Harness\nURL=\nCANDIDATES=[{"proc":"哔哩哔哩","title":"40 分钟速通《数据结构》"},{"proc":"chrome","title":"个人邮箱"}]\n')
  const picked = selectSignalFromObservation(withCandidates, 4)
  assert.equal(picked.title, '40 分钟速通《数据结构》')
  assert.equal(picked.source, 'bilibili-client-title')
  // B 站客户端日志中的 bvid 能区分同名视频；依然是当前视频标题时才使用，不能把首页认成视频。
  const clientVideo = parseForeground('TITLE=WorkBuddy\nPROC=WorkBuddy-app\nURL=\nBVID=\nCANDIDATES=[{"proc":"哔哩哔哩","title":"什么是模拟信号？数字信号？区别是什么？它们又是如何完成转换的？","bvid":"BV1Vp411o7aC"}]\n')
  const linked = selectSignalFromObservation(clientVideo, 4)
  assert.equal(linked.bvid, 'BV1Vp411o7aC')
  assert.equal(linked.source, 'bilibili-client-video')
  const clientHome = parseForeground('TITLE=哔哩哔哩 (゜-゜)つロ 干杯~-bilibili\nPROC=哔哩哔哩\nURL=\nBVID=BV1Vp411o7aC\nCANDIDATES=[]\n')
  assert.equal(selectSignalFromObservation(clientHome, 4), null)
  assert.match(FOREGROUND_PS1, /Open player window/)
  // 客户端历史会标记当前播放的 uuid；必须把 bvid + 分 P 一起带入信号，
  // 不能把同一 BV 的第二节课当成第一节课的重复信号静默掉。
  const clientLesson = parseForeground('TITLE=线性代数\nPROC=哔哩哔哩\nURL=\nBVID=BV1Vp411o7aC\nPAGE=2\nCANDIDATES=[{"proc":"哔哩哔哩","title":"线性代数","bvid":"BV1Vp411o7aC","page":2}]\n')
  const lessonSignal = signalFromObservation(clientLesson, 4)
  assert.equal(lessonSignal.page, 2)
  assert.equal(lessonSignal.url, 'https://www.bilibili.com/video/BV1Vp411o7aC/?p=2')
  assert.equal(observationKey(lessonSignal), 'bv:BV1Vp411o7aC:2')
  assert.equal(selectSignalFromObservation(clientLesson, 4).page, 2)
})

test('没有字幕且音频转写失败时，任务应重试而不是生成仅凭简介的笔记', async (t) => {
  const bili = new FakeBili()
  bili.rows.set('BV5TEST', {
    bvid: 'BV5TEST', aid: 505, title: 'React.memo props 比较机制', desc: '本节讲解 React.memo 如何比较 props，以及对象和数组引用比较的区别。', owner: '黑马老师',
    pages: [{ cid: '5501', page: 1, part: 'React.memo', durationSec: 720 }], sub: [],
  })
  const env = await makeService({ bili })
  t.after(() => { env.service.stop(); env.store.close(); removeTemp(env.base) })
  env.service.transcriber = async () => { throw new Error('音频下载连续 3 次失败：SSL EOF') }
  const queued = await env.service.acceptSignal({ url: 'https://www.bilibili.com/video/BV5TEST/' })
  assert.equal(queued.status, 'queued')
  await env.service.tick()
  const job = env.store.getJob(queued.videoId)
  assert.equal(job.state, 'retry', '音频失败应是可重试错误，不能当作转写成功')
  assert.match(job.error, /没有公开字幕/)
  assert.match(job.error, /SSL EOF/)
  assert.equal(env.store.getNote(queued.videoId), null, '不能留下仅有简介的假终版')
})

test('没有字幕时使用本地音频转写文本，并把 ASR 证据写入终版笔记', async (t) => {
  const bili = new FakeBili()
  bili.rows.set('BV6TEST', {
    bvid: 'BV6TEST', aid: 606, title: 'React.memo props 比较机制', desc: '本节介绍 React.memo 的 props 比较。', owner: '黑马老师',
    pages: [{ cid: '6601', page: 1, part: 'React.memo', durationSec: 720 }], sub: [],
  })
  const env = await makeService({ bili })
  t.after(() => { env.service.stop(); env.store.close(); removeTemp(env.base) })
  env.service.transcriber = async () => [{ fromMs: 0, toMs: 3000, text: 'React.memo 会用 Object.is 比较新旧 props。', origin: 'asr' }]
  const queued = await env.service.acceptSignal({ url: 'https://www.bilibili.com/video/BV6TEST/' })
  await env.service.tick()
  assert.equal(env.store.getJob(queued.videoId).state, 'done')
  const video = env.store.getVideo(queued.videoId)
  assert.equal(video.coverage.transcriptAvailable, true)
  assert.equal(video.coverage.transcriptSource, 'local-asr')
  const note = env.store.getNote(queued.videoId)
  assert.ok(note.note.sections.length > 0)
  assert.match(JSON.stringify(note.evidence), /React\.memo 会用 Object\.is 比较新旧 props/)
})

test('分屏候选直接枚举所有可见顶层窗口，不依赖单个进程主窗口', () => {
  // 同一浏览器进程可以有多个窗口，不能被 Process.MainWindowTitle 截成一个。
  assert.match(FOREGROUND_PS1, /EnumWindows/)
  assert.match(FOREGROUND_PS1, /IsWindowVisible/)
  assert.doesNotMatch(FOREGROUND_PS1, /MainWindowTitle/)
  // “哔哩哔哩”用码点构造，避免 Windows PowerShell 5.1 按代码页误读中文进程名。
  assert.match(FOREGROUND_PS1, /0x54D4,0x54E9,0x54D4,0x54E9/)
  const observed = parseForeground('TITLE=API Keys - Google Chrome\nPROC=chrome\nURL=\nCANDIDATES=[{"proc":"chrome","title":"API Keys - Google Chrome"},{"proc":"chrome","title":"40 分钟速通《数据结构》_哔哩哔哩_bilibili - Google Chrome"},{"proc":"哔哩哔哩","title":"40 分钟速通《数据结构》"}]\n')
  const picked = selectSignalFromObservation(observed, 4)
  assert.equal(picked.title, '40 分钟速通《数据结构》')
  assert.equal(picked.source, 'bilibili-client-title')
})

test('同名视频暂时无法唯一确认时不会永久静默，冷却后会重新解析', async (t) => {
  const env = await makeService()
  t.after(() => { env.service.stop(); env.store.close(); removeTemp(env.base) })
  const title = '什么是模拟信号？数字信号？区别是什么？'
  const raw = { proc: '哔哩哔哩', title, url: '', bvid: null }
  const key = observationKey(signalFromObservation(raw, 4))
  env.bili.search = async () => ({ found: false, reason: '多个视频标题相近，无法确定当前视频' })
  const first = await env.service.acceptSignal({ title, source: 'bilibili-client-title' })
  assert.equal(first.status, 'ignored')
  assert.equal(env.store.getSignal(key).status, 'unresolved')
  // 模拟两分钟冷却结束：同一标题必须允许重新解析，而不是一直显示“已识别过”。
  env.store.db.prepare('UPDATE signals SET updated_at=? WHERE key=?').run(Date.now() - 121000, key)
  env.bili.search = async () => ({ found: true, bvid: 'BV1TEST', title: 'React Hooks 实战', similarity: 1 })
  const second = await env.service.acceptSignal({ title, source: 'bilibili-client-title' })
  assert.equal(second.status, 'queued')
})

test('笔记校验只保留真实证据；观众观点不能引用讲师证据', () => {
  const evidence = buildEvidence({ desc: '这是足够长的视频简介，介绍依赖数组和清理函数。', subtitles: [{ fromMs: 1000, toMs: 5000, text: '依赖数组决定何时重新执行。' }], danmaku: [{ text: '这里有点疑惑', timeMs: 2000 }], comments: [], availability: { danmaku: true, comments: false } })
  const note = validateNote({
    summary: '概览内容足够长且可读',
    takeaways: ['带走一点'],
    sections: [{
      title: '主题',
      points: [{ text: '有效点', aside: '一句克制的补充', evidenceIds: ['T1', 'NOPE'] }, { text: '假引用', evidenceIds: ['NOPE'] }],
      extensions: [
        { title: '用实际场景理解', body: '结合视频里的“有效点”，可以把它放到实际场景中理解。\n\n### 先看一个场景\n- 先把条件写下来。\n- 再把动作和结果对应起来。', evidenceIds: ['T1'] },
        { title: '假来源', body: '不能保留的拓展。', evidenceIds: ['NOPE'] },
      ],
    }],
    pitfalls: [{ text: '易错', evidenceIds: ['M1'] }],
    audienceInsights: [{ text: '观众意见', evidenceIds: ['D1', 'T1'] }, { text: '假的观众意见', evidenceIds: ['T1'] }],
    reviewQuestions: [{ question: '问', answer: '答' }],
  }, evidence)
  assert.deepEqual(note.sections[0].points[0].evidenceIds, ['T1'])
  assert.equal(note.sections[0].points[0].aside, '一句克制的补充')
  assert.equal(note.sections[0].points.length, 1)
  assert.equal(note.sections[0].extensions.length, 1)
  assert.deepEqual(note.sections[0].extensions[0].evidenceIds, ['T1'])
  assert.match(note.sections[0].extensions[0].body, /### 先看一个场景/)
  assert.equal(note.sections[0].extensions[0].advantages, undefined)
  assert.deepEqual(note.audienceInsights[0].evidenceIds, ['D1'])
  assert.equal(note.audienceInsights.length, 1)
})

test('知识主题按讲解时间排序，不按模型的教材目录顺序扩展', () => {
  const evidence = buildEvidence({
    desc: '', subtitles: [
      { fromMs: 1000, toMs: 5000, text: '先讲第一个问题' },
      { fromMs: 60000, toMs: 65000, text: '接着讲第二个问题' },
    ], danmaku: [], comments: [], availability: { danmaku: true, comments: true },
  })
  const validated = validateNote({
    summary: '按视频顺序概括两个问题。', takeaways: ['先一后二'],
    sections: [
      { title: '模型的第二个标题', points: [{ text: '第二段讲解。', evidenceIds: ['T2'] }] },
      { title: '模型的第一个标题', points: [{ text: '第一段讲解。', evidenceIds: ['T1'] }] },
    ],
  }, evidence)
  assert.deepEqual(validated.sections.map((s) => s.title), ['模型的第一个标题', '模型的第二个标题'])
})

test('补充最多保留三处，其余要点只复述视频所讲', () => {
  const evidence = buildEvidence({ desc: '', subtitles: [
    { fromMs: 1000, toMs: 5000, text: '先讲第一个问题' },
    { fromMs: 60000, toMs: 65000, text: '接着讲第二个问题' },
    { fromMs: 120000, toMs: 125000, text: '然后讲第三个问题' },
    { fromMs: 180000, toMs: 185000, text: '最后讲第四个问题' },
  ], danmaku: [], comments: [], availability: { danmaku: true, comments: true } })
  const validated = validateNote({
    summary: '四个问题的概括。', takeaways: ['四个问题'],
    sections: [1, 2, 3, 4].map((n) => ({ title: `问题 ${n}`, points: [{ text: `第 ${n} 段视频的内容。`, aside: `补充 ${n}`, evidenceIds: [`T${n}`] }] })),
  }, evidence)
  assert.equal(validated.sections.flatMap((s) => s.points).filter((p) => p.aside).length, 3)
  assert.equal(validated.sections[3].points[0].aside, '')
})

test('新视频建资料，重复或非课程静默；已有学科更新同一手册，新学科另建手册', async (t) => {
  const env = await makeService()
  t.after(() => { env.service.stop(); env.store.close(); removeTemp(env.base) })

  const first = await env.service.acceptSignal({ url: 'https://www.bilibili.com/video/BV1TEST/?p=1', title: 'React Hooks 实战' })
  assert.equal(first.status, 'queued')
  await env.service.tick()
  let video = env.store.getVideo(first.videoId)
  assert.equal(video.status, 'delivered')
  assert.equal(env.store.listSubjects().length, 1)
  const subjectId = env.store.listSubjects()[0].id
  const vDoc = env.store.getDocument(`video:${first.videoId}`)
  const hb = env.store.getDocument(`handbook:${subjectId}`)
  assert.ok(existsSync(vDoc.path))
  assert.ok(existsSync(hb.path))
  const text = readDocxText(vDoc.path)
  assert.match(text, /知识地图/)
  assert.match(text, /依赖数组/)
  assert.match(text, /弹幕与评论在关注什么/)
  assert.doesNotMatch(text, /```|mermaid/i)
  assert.match(text, /React Hooks 实战 · 基础/, 'Word 标题要标明当前分 P，不能只写整门课程名')
  assert.equal(env.store.getSession(first.videoId)?.status || 'none', 'none') // 测试注入的是交付替身

  const duplicate = await env.service.acceptSignal({ bvid: 'BV1TEST', page: 2, title: 'React Hooks 实战' })
  assert.equal(duplicate.status, 'queued', '同一视频的另一个分 P 是新的一课')
  await env.service.tick()
  assert.equal(env.store.listSubjects().length, 1, '同一学科没有新建第二本手册')
  assert.equal(env.store.notesForSubject(subjectId).length, 2)
  const again = await env.service.acceptSignal({ bvid: 'BV1TEST', page: 1, title: 'React Hooks 实战' })
  assert.equal(again.status, 'duplicate')
  const before = env.store.stats().videos
  await env.service.tick()
  assert.equal(env.store.stats().videos, before, '重复视频不产生任务')

  const sameTitleDifferentVideo = await env.service.acceptSignal({ url: 'https://www.bilibili.com/video/BV4TEST/' })
  assert.equal(sameTitleDifferentVideo.status, 'queued')
  await env.service.tick()
  assert.equal(env.store.listSubjects().length, 1)
  assert.equal(env.store.notesForSubject(subjectId).length, 3)

  const python = await env.service.acceptSignal({ url: 'https://www.bilibili.com/video/BV2TEST/' })
  assert.equal(python.status, 'queued')
  await env.service.tick()
  const subjects = env.store.listSubjects()
  assert.equal(subjects.length, 2)
  assert.ok(subjects.some((s) => s.name === 'Python 数据分析'))
  assert.equal(env.store.getVideo(python.videoId).status, 'delivered')
  assert.ok(existsSync(env.store.getDocument('overview').path))
})

test('非课程被忽略且没有文档和会话；暂时的入队错误不占用去重记录', async (t) => {
  const env = await makeService()
  t.after(() => { env.service.stop(); env.store.close(); removeTemp(env.base) })
  const r = await env.service.acceptSignal({ url: 'https://www.bilibili.com/video/BV3TEST/' })
  assert.equal(r.status, 'queued')
  await env.service.tick()
  assert.equal(env.store.getVideo(r.videoId).status, 'ignored')
  assert.equal(env.store.stats().notes, 0)
  assert.equal(env.store.stats().sessions, 0)
  assert.equal((await env.service.acceptSignal({ url: 'https://www.bilibili.com/video/BV3TEST/' })).status, 'duplicate')

  const failing = await makeService({ bili: { search: async () => ({ found: false }) } })
  t.after(() => { failing.store.close(); removeTemp(failing.base) })
  const bad = await failing.service.acceptSignal({ title: '标题找不到对应视频' })
  assert.equal(bad.status, 'ignored')
  const again = await failing.service.acceptSignal({ title: '标题找不到对应视频' })
  assert.equal(again.status, 'duplicate', '确定的无效候选记录后不再反复请求')
})

test('生成 Word 后投递失败，重试复用笔记与手册，不会重复学科或课程', async (t) => {
  let deliveries = 0
  const env = await makeService({ deliver: async () => { deliveries++; if (deliveries === 1) throw new Error('投递临时失败'); return { status: 'delivered', memory: { status: 'requested' } } } })
  t.after(() => { env.service.stop(); env.store.close(); removeTemp(env.base) })
  const r = await env.service.acceptSignal({ url: 'https://www.bilibili.com/video/BV1TEST/' })
  await env.service.tick()
  assert.equal(env.store.getJob(r.videoId).state, 'retry')
  const noteBefore = env.store.getNote(r.videoId)
  await new Promise((r) => setTimeout(r, 5))
  await env.service.tick()
  assert.equal(env.store.getJob(r.videoId).state, 'done')
  assert.equal(env.store.getVideo(r.videoId).status, 'delivered')
  assert.equal(env.store.getNote(r.videoId).createdAt, noteBefore.createdAt)
  assert.equal(env.store.listSubjects().length, 1)
  assert.equal(env.store.notesForSubject(env.store.listSubjects()[0].id).length, 1)
  assert.equal(deliveries, 2)
})

test('暂停会阻止 worker；恢复后继续；失败任务可以显式重试', async (t) => {
  const env = await makeService()
  t.after(() => { env.service.stop(); env.store.close(); removeTemp(env.base) })
  env.store.paused = true
  const r = await env.service.acceptSignal({ url: 'https://www.bilibili.com/video/BV1TEST/' })
  await env.service.tick()
  assert.equal(env.store.getVideo(r.videoId).status, 'queued')
  env.store.paused = false
  await env.service.tick()
  assert.equal(env.store.getVideo(r.videoId).status, 'delivered')
})

test('实时草稿逐段写入，完整讲解后标记终版修订，拓展写入 Word', async (t) => {
  const env = await makeService()
  t.after(() => { env.service.stop(); env.store.close(); removeTemp(env.base) })
  const accepted = await env.service.acceptSignal({ url: 'https://www.bilibili.com/video/BV1TEST/?p=1', title: 'React Hooks 实战' })
  assert.equal(accepted.status, 'queued')
  await env.service.tick()
  const live = env.service.liveDraft
  assert.ok(live, '整理时应创建实时草稿')
  assert.equal(live.videoId, accepted.videoId)
  assert.equal(live.status, 'revised')
  assert.equal(live.totalParts, 1)
  assert.match(live.parts[0].text, /实时草稿/)
  assert.match(live.parts[0].text, /拓展讲解（非讲师原话）/)
  assert.ok(live.revision > 1, '每个增量都应产生新的实时版本')
  const previousRevision = live.revision
  env.service.beginLiveDraft({ videoId: accepted.videoId, title: '再次整理' })
  assert.ok(env.service.liveDraft.revision > previousRevision, '同一视频的新一轮流式草稿不能重置版本号，否则页面会把它当旧快照丢弃')
  const note = env.store.getNote(accepted.videoId).note
  assert.equal(note.finalVersion, true)
  assert.equal(note.revisedFromDraft, true)
  assert.equal(note.sections[0].extensions.length, 1)
  const videoDoc = env.store.getDocument(`video:${accepted.videoId}`)
  const text = readDocxText(videoDoc.path)
  assert.match(text, /拓展讲解（结合视频知识点 · AI 补充，非讲师原话）/)
  assert.match(text, /把 Hook 想成状态的小盒子/)
  assert.match(text, /为什么更容易复用/)
  assert.match(text, /状态和修改它的逻辑待在同一个函数里/)
  assert.match(text, /const MemoChild = memo\(Child\)/)
  assert.match(text, /基本类型的值/)
  assert.doesNotMatch(text, /转写/)
})
