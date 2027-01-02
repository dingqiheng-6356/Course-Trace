import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { KbIndex, chunkVerification } from '../lib/kb.js'
import { KbAsker } from '../lib/ask.js'
import { TraceStore } from '../lib/db.js'
import { CourseTraceDaemon } from '../lib/daemon.js'
import { root, tempRoot, removeTemp } from './helpers.js'

const HEADERS = { 'Content-Type': 'application/json', 'X-CourseTrace': '1' }

function seedSubject(store, id, name, keywords = []) {
  return store.insertSubject({ id, name, aliases: [], keywords, createdAt: 1, updatedAt: 1 })
}

function seedNote(store, { videoId, bvid, cid, title, part = '', subjectId, createdAt = Date.now(), metadata = {}, note, evidence }) {
  if (store.getVideo(videoId)) {
    store.updateVideo(videoId, { title, part, subjectId, metadata, bvid, cid })
  } else {
    store.insertVideo({
      id: videoId, bvid, cid, page: 1, part, title, subjectId,
      url: `https://www.bilibili.com/video/${bvid}/?p=1`, createdAt, metadata,
    })
  }
  store.saveNote({ videoId, subjectId, note, evidence })
}

function makeDataset() {
  const base = tempRoot('ask-data')
  const store = new TraceStore(join(base, 'data', 'coursetrace.db'))
  const front = seedSubject(store, 'sub_front', '前端开发', ['React', 'Hooks'])
  const py = seedSubject(store, 'sub_py', 'Python 数据分析', ['pandas', '数据分析'])
  seedNote(store, {
    videoId: 'BV1:1101', bvid: 'BV1', cid: '1101', title: 'React Hooks 实战', part: '基础', subjectId: front.id,
    metadata: { tags: ['React', 'Hooks'] },
    evidence: [
      { id: 'T1', kind: 'transcript', text: 'Hook 让函数组件可以复用状态逻辑。', timeMs: 10000, toMs: 15000 },
      { id: 'T2', kind: 'transcript', text: '依赖数组决定 effect 何时重新执行。', timeMs: 60000, toMs: 65000 },
      { id: 'F1', kind: 'frame', text: 'useEffect(() => {}, [count])', timeMs: 30000, toMs: 40000 },
    ],
    note: {
      summary: '本课讲解 React Hooks 的状态复用与依赖数组。',
      takeaways: ['依赖数组控制 effect 重新执行。'],
      keywords: ['React', 'Hooks'],
      sections: [{
        title: '依赖数组',
        points: [
          { text: 'Hook 让函数组件可以复用状态逻辑。', evidenceIds: ['T1'] },
          { text: '依赖数组决定 effect 何时重新执行。', evidenceIds: ['T2'] },
        ],
        extensions: [{ title: '生活类比', body: '把依赖数组想成开关，只有列出的值变化才触发 effect。', evidenceIds: ['T2'] }],
      }],
      pitfalls: [{ text: '不要漏写依赖数组。', evidenceIds: ['T2'] }],
      audienceInsights: [],
      reviewQuestions: [{ question: '依赖数组决定什么？', answer: '决定 effect 何时重新执行。' }],
      verification: { status: 'verified', checkedAt: 1, summary: { total: 3 }, claims: [] },
    },
  })
  seedNote(store, {
    videoId: 'BV2:2201', bvid: 'BV2', cid: '2201', title: 'Python 数据分析入门', part: '第一讲', subjectId: py.id,
    evidence: [{ id: 'T1', kind: 'transcript', text: '先检查数据质量，再计算统计量。', timeMs: 5000, toMs: 9000 }],
    note: {
      summary: '使用 Python 做数据分析，先清洗数据再计算统计量。',
      takeaways: ['数据分析从明确问题开始。'],
      keywords: ['Python', '数据分析'],
      sections: [{ title: '数据清洗', points: [{ text: '先检查缺失值和异常值，再计算统计量。', evidenceIds: ['T1'] }], extensions: [] }],
      pitfalls: [], audienceInsights: [], reviewQuestions: [],
      // 旧笔记没有 verification 字段，检索时必须如实显示尚未核验。
    },
  })
  const index = new KbIndex(join(base, 'data', 'kb-index.sqlite'))
  return { base, store, index, front, py }
}

function cleanup(ctx) {
  try { ctx.index?.close() } catch { /* ignore */ }
  try { ctx.store?.close() } catch { /* ignore */ }
  removeTemp(ctx.base)
}

function scriptedAnalyzer(handler) {
  const state = { calls: [], prompts: [] }
  return {
    state,
    async complete({ prompt }) {
      state.calls.push(prompt)
      state.prompts.push(prompt)
      return typeof handler === 'function' ? handler(prompt, state.calls.length) : handler
    },
  }
}

test('索引建立、中文问题检索与跨学科跨课程命中', () => {
  const ctx = makeDataset()
  try {
    const sync = ctx.index.sync(ctx.store)
    assert.equal(sync.notes, 2)
    assert.ok(sync.chunks >= 6)
    assert.ok(existsSync(join(ctx.base, 'data', 'kb-index.sqlite')))
    assert.equal(ctx.index.sync(ctx.store).unchanged, 2, '未变化的笔记不重复建索引')

    const hooks = ctx.index.search('我之前在哪节课看过依赖数组？')
    assert.ok(hooks.results.length >= 1)
    assert.equal(hooks.results[0].subject, '前端开发')
    assert.equal(hooks.results[0].sectionTitle, '依赖数组')
    assert.ok([10000, 60000].includes(hooks.results[0].timeMs), '命中片段时间应对齐到对应证据的时间点')
    assert.ok(hooks.results[0].sourceTypes.includes('transcript'))
    assert.equal(hooks.results[0].verificationStatus, 'verified')
    assert.ok(hooks.results[0].evidenceIds.includes('T2'))
    assert.ok(hooks.results.filter((r) => r.videoId === 'BV1:1101').length <= 2, '同一篇笔记不能占满结果')

    const py = ctx.index.search('数据分析的步骤')
    assert.ok(py.results.length >= 1)
    assert.equal(py.results[0].subject, 'Python 数据分析')
    assert.equal(py.results[0].verificationStatus, 'unverified')
    assert.equal(py.results[0].verificationLabel, '尚未核验')

    // 同一问题里同时涉及两个学科，结果应能跨学科返回。
    const both = ctx.index.search('Hooks 依赖数组 和 Python 数据分析')
    assert.ok(new Set(both.results.map((r) => r.subject)).size >= 2, '跨学科检索应同时覆盖两个学科')
    const extSearch = ctx.index.search('把依赖数组想成开关')
    const ext = extSearch.results.find((r) => r.kind === 'extension')
    assert.ok(ext, '拓展讲解应单独可检索')
    assert.ok(ext.sourceTypes.includes('extension'))
    assert.ok(ext.sourceLabels.includes('AI 拓展（非讲师原话）'))
  } finally { cleanup(ctx) }
})

test('新增、重新整理、删除笔记后索引增量更新，不引用已删除来源', () => {
  const ctx = makeDataset()
  try {
    ctx.index.sync(ctx.store)
    const math = seedSubject(ctx.store, 'sub_math', '高等数学', ['动量'])
    seedNote(ctx.store, {
      videoId: 'BV3:3301', bvid: 'BV3', cid: '3301', title: '机器学习数学基础', subjectId: math.id,
      evidence: [{ id: 'T1', kind: 'transcript', text: '动量优化器利用历史梯度加速收敛。', timeMs: 12000 }],
      note: {
        summary: '讲解动量优化器。', takeaways: ['利用历史梯度。'], keywords: ['动量优化器'],
        sections: [{ title: '动量优化器', points: [{ text: '动量优化器利用历史梯度加速收敛。', evidenceIds: ['T1'] }], extensions: [] }],
        pitfalls: [], audienceInsights: [], reviewQuestions: [],
      },
    })
    let info = ctx.index.sync(ctx.store)
    assert.equal(info.added, 1)
    assert.equal(info.notes, 3)
    assert.equal(ctx.index.search('动量优化器').results[0].videoId, 'BV3:3301')

    // 重新整理：原文替换后旧内容不能再被检索到。
    seedNote(ctx.store, {
      videoId: 'BV3:3301', bvid: 'BV3', cid: '3301', title: '机器学习数学基础', subjectId: math.id,
      evidence: [{ id: 'T1', kind: 'transcript', text: '反向传播用链式法则逐层求梯度。', timeMs: 15000 }],
      note: {
        summary: '重新整理后讲解反向传播。', takeaways: ['链式法则逐层求导。'], keywords: ['反向传播'],
        sections: [{ title: '反向传播', points: [{ text: '反向传播用链式法则逐层求梯度。', evidenceIds: ['T1'] }], extensions: [] }],
        pitfalls: [], audienceInsights: [], reviewQuestions: [],
      },
    })
    info = ctx.index.sync(ctx.store)
    assert.equal(info.updated, 1)
    assert.equal(ctx.index.search('反向传播').results[0].videoId, 'BV3:3301')
    assert.ok(!ctx.index.search('麦克风专属旧术语').results.some((r) => r.videoId === 'BV3:3301'))
    assert.ok(!ctx.index.search('动量优化器').results.some((r) => r.videoId === 'BV3:3301'), '旧文本不应继续命中')

    // 删除笔记：先把内容改成唯一词再删除，确认同步后彻底消失。
    seedNote(ctx.store, {
      videoId: 'BV3:3301', bvid: 'BV3', cid: '3301', title: '机器学习数学基础', subjectId: math.id,
      evidence: [{ id: 'T1', kind: 'transcript', text: '独有删除测试词条甲。', timeMs: 1000 }],
      note: {
        summary: '独有删除测试词条甲。', takeaways: ['删除测试'], keywords: ['删除测试'],
        sections: [{ title: '独有删除测试词条甲', points: [{ text: '独有删除测试词条甲。', evidenceIds: ['T1'] }], extensions: [] }],
        pitfalls: [], audienceInsights: [], reviewQuestions: [],
      },
    })
    ctx.index.sync(ctx.store)
    assert.ok(ctx.index.search('独有删除测试词条甲').results.length > 0)
    ctx.store.db.prepare('DELETE FROM notes WHERE video_id = ?').run('BV3:3301')
    info = ctx.index.sync(ctx.store)
    assert.equal(info.removed, 1)
    assert.equal(ctx.index.search('独有删除测试词条甲').results.length, 0)
    const leftover = ctx.index.db.prepare('SELECT COUNT(*) AS n FROM kb_chunks WHERE video_id = ?').get('BV3:3301').n
    assert.equal(Number(leftover), 0)
    const postings = ctx.index.db.prepare("SELECT COUNT(*) AS n FROM kb_postings WHERE chunk_id NOT IN (SELECT id FROM kb_chunks)").get().n
    assert.equal(Number(postings), 0, '删除笔记后不能留下孤儿倒排项')
  } finally { cleanup(ctx) }
})

test('没有足够相关内容时不调用模型编造，并给出最接近的相关笔记', async () => {
  const ctx = makeDataset()
  try {
    ctx.index.sync(ctx.store)
    const analyzer = scriptedAnalyzer(JSON.stringify({ answer: '编造 [1]', cited: [1], conflict: false, insufficient: false }))
    const asker = new KbAsker({ index: ctx.index, analyzer })
    const none = await asker.ask({ question: '量子纠缠的数学证明是什么？' })
    assert.equal(none.ok, true)
    assert.equal(none.status, 'no_results')
    assert.equal(none.answered, false)
    assert.match(none.answer, /现有笔记里没有足够依据/)
    assert.deepEqual(none.sources, [])
    assert.equal(analyzer.state.calls.length, 0, '检索不到依据时绝不能调用模型硬答')

    const weak = await asker.ask({ question: 'Hook 量子纠缠' })
    assert.equal(weak.status, 'no_results')
    assert.ok(weak.related.length >= 1, '应给出最接近的相关笔记')
    assert.equal(weak.related[0].videoId, 'BV1:1101')
    assert.equal(analyzer.state.calls.length, 0)

    const emptyStoreBase = tempRoot('ask-empty')
    const emptyStore = new TraceStore(join(emptyStoreBase, 'db.sqlite'))
    const emptyIndex = new KbIndex(join(emptyStoreBase, 'kb.sqlite'))
    try {
      emptyIndex.sync(emptyStore)
      const emptyAsker = new KbAsker({ index: emptyIndex, analyzer })
      const noNotes = await emptyAsker.ask({ question: '依赖数组是什么' })
      assert.equal(noNotes.status, 'no_results')
      assert.equal(analyzer.state.calls.length, 0)
    } finally { emptyIndex.close(); emptyStore.close(); removeTemp(emptyStoreBase) }
  } finally { cleanup(ctx) }
})

test('回答引用必须来自本次检索结果，虚构或缺失引用会被拒绝', async () => {
  const ctx = makeDataset()
  try {
    ctx.index.sync(ctx.store)
    const okAnalyzer = scriptedAnalyzer(JSON.stringify({ answer: 'Hook 让函数组件复用状态逻辑 [1]。', cited: [1], conflict: false, insufficient: false }))
    const asker = new KbAsker({ index: ctx.index, analyzer: okAnalyzer })
    const ok = await asker.ask({ question: 'Hook 能做什么？' })
    assert.equal(ok.ok, true)
    assert.equal(ok.status, 'answered')
    assert.equal(ok.sources.length, 1)
    assert.equal(ok.sources[0].index, 1)
    assert.equal(ok.sources[0].videoId, 'BV1:1101')
    assert.ok(ok.sources[0].sectionTitle)
    assert.ok(ok.sources[0].snippet.includes('Hook'))
    assert.equal(okAnalyzer.state.calls.length, 1)
    assert.match(okAnalyzer.state.prompts[0], /\[1\] 学科：前端开发/)
    assert.ok(!okAnalyzer.state.prompts[0].includes('使用 Python 做数据分析'), '无关笔记不应出现在检索片段中')

    // 换一个问题，引用编号必须对应本次检索到的来源。
    const pyAnalyzer = scriptedAnalyzer(JSON.stringify({ answer: '先用 Python 清洗数据再计算统计量 [1]。', cited: [1] }))
    const pyAsker = new KbAsker({ index: ctx.index, analyzer: pyAnalyzer })
    const py = await pyAsker.ask({ question: '数据分析怎么开始？' })
    assert.equal(py.status, 'answered')
    assert.equal(py.sources[0].subject, 'Python 数据分析')

    const fakeAnalyzer = scriptedAnalyzer(JSON.stringify({ answer: '这里有依据 [9]。', cited: [9] }))
    const fake = await new KbAsker({ index: ctx.index, analyzer: fakeAnalyzer }).ask({ question: '依赖数组决定什么？' })
    assert.equal(fake.ok, false)
    assert.equal(fake.status, 'failed')
    assert.match(fake.message, /不存在的来源编号/)
    assert.equal(fake.answer, undefined, '校验失败时不能返回伪造来源的回答')
    assert.equal(fakeAnalyzer.state.calls.length, 2, '引用校验失败会重试一次后明确失败')

    const uncitedAnalyzer = scriptedAnalyzer(JSON.stringify({ answer: '依赖数组决定 effect 何时重新执行。', cited: [] }))
    const uncited = await new KbAsker({ index: ctx.index, analyzer: uncitedAnalyzer }).ask({ question: '依赖数组决定什么？' })
    assert.equal(uncited.status, 'failed')
    assert.match(uncited.message, /来源编号|引用校验/)

    const badJson = scriptedAnalyzer('这不是 JSON')
    const bad = await new KbAsker({ index: ctx.index, analyzer: badJson }).ask({ question: '依赖数组决定什么？' })
    assert.equal(bad.ok, false)
    assert.equal(bad.status, 'failed')
    assert.match(bad.message, /引用校验/)
    assert.equal(badJson.state.calls.length, 2)
  } finally { cleanup(ctx) }
})

test('核验状态、旧笔记、VLM 画面解读、观众讨论与 AI 拓展的来源语义正确', async () => {
  const ctx = makeDataset()
  try {
    // 给旧笔记增加 VLM-only 知识点、观众讨论和拓展，并用唯一词便于检索定位。
    const old = ctx.store.getNote('BV2:2201')
    old.note.sections.push({
      title: '抛物线图示',
      points: [{ text: '画面解读显示抛物线顶点位于坐标系第一象限。', evidenceIds: ['V1'] }],
      extensions: [{ title: '抛物线类比', body: '可以把抛物线顶点想成投篮的最高点，这是 AI 拓展说明。', evidenceIds: ['V1'] }],
    })
    old.note.audienceInsights = [{ text: '观众在追问清理函数的执行时机。', evidenceIds: ['D1'] }]
    old.evidence.push(
      { id: 'V1', kind: 'vlm', text: '画面解读：坐标系中有开口向上的抛物线，顶点在第一象限', timeMs: 30000, toMs: 40000, origin: 'local-vlm', model: 'fake-vl' },
      { id: 'D1', kind: 'danmaku', text: '清理函数什么时候运行', timeMs: 25000 },
    )
    ctx.store.saveNote({ videoId: 'BV2:2201', subjectId: ctx.py.id, note: old.note, evidence: old.evidence })
    ctx.index.sync(ctx.store)

    const vlmSearch = ctx.index.search('抛物线顶点在哪个象限')
    const vlmTop = vlmSearch.results.find((r) => r.sectionTitle === '抛物线图示' && r.kind === 'section')
    assert.ok(vlmTop, '应检索到 VLM 画面解读所在段落')
    assert.ok(vlmTop.sourceTypes.includes('vlm'))
    assert.ok(!vlmTop.sourceTypes.includes('transcript'))
    assert.equal(vlmTop.verificationStatus, 'unverified')
    const extChunk = vlmSearch.results.find((r) => r.kind === 'extension')
    assert.ok(extChunk && extChunk.sourceTypes.includes('extension'))

    // 把 VLM 画面解读说成老师原话，必须被拒绝。
    const misattribute = scriptedAnalyzer(JSON.stringify({ answer: '老师讲到抛物线顶点在第一象限 [1]。', cited: [1] }))
    const r1 = await new KbAsker({ index: ctx.index, analyzer: misattribute }).ask({ question: '抛物线顶点在哪个象限？' })
    assert.equal(r1.status, 'failed')
    assert.match(r1.message, /讲师|老师|引用校验/)

    // 正确标注为画面解读并提示尚未核验，可以通过并附带来源边界提示。
    const correct = scriptedAnalyzer(JSON.stringify({ answer: '画面解读显示抛物线顶点位于第一象限 [1]，该来源尚未核验。', cited: [1] }))
    const r2 = await new KbAsker({ index: ctx.index, analyzer: correct }).ask({ question: '抛物线顶点在哪个象限？' })
    assert.equal(r2.status, 'answered')
    assert.ok(r2.sources[0].sourceTypes.includes('vlm'))
    assert.ok(r2.sources[0].sourceLabels.includes('AI 画面解读'))
    assert.equal(r2.sources[0].verificationLabel, '尚未核验')
    assert.ok(r2.caveats.some((x) => /尚未核验/.test(x)))
    assert.ok(r2.caveats.some((x) => /AI 画面解读/.test(x)))

    const audienceSearch = ctx.index.search('观众在讨论清理函数执行时机')
    assert.ok(audienceSearch.results.some((r) => r.kind === 'audience' && r.sourceTypes.includes('audience')))
    const audienceMis = scriptedAnalyzer(JSON.stringify({ answer: '老师指出清理函数何时运行 [1]。', cited: [1] }))
    const r3 = await new KbAsker({ index: ctx.index, analyzer: audienceMis }).ask({ question: '清理函数什么时候运行？' })
    assert.equal(r3.status, 'failed', '观众讨论不能当成讲师原话')

    // 未核验来源不能声称已核验。
    const verifiedClaim = scriptedAnalyzer(JSON.stringify({ answer: '数据分析先清洗数据 [1]，该内容已经完成核验。', cited: [1] }))
    const r4 = await new KbAsker({ index: ctx.index, analyzer: verifiedClaim }).ask({ question: '数据分析先做什么？' })
    assert.equal(r4.status, 'failed')
    assert.match(r4.message, /核验|引用校验/)

    // 只客观引用未核验的旧笔记可以通过，但必须带出“尚未核验”。
    const plain = scriptedAnalyzer(JSON.stringify({ answer: '笔记里提到数据分析先检查数据质量 [1]。', cited: [1] }))
    const r5 = await new KbAsker({ index: ctx.index, analyzer: plain }).ask({ question: '数据分析先做什么？' })
    assert.equal(r5.status, 'answered')
    assert.equal(r5.sources[0].verificationLabel, '尚未核验')
    assert.ok(r5.caveats.some((x) => /尚未核验/.test(x)))

    // 逐段核验状态映射。
    assert.equal(chunkVerification({ verification: { status: 'verified' } }, 'section', 0).status, 'verified')
    assert.equal(chunkVerification({}, 'section', 0).status, 'unverified')
    const needsReview = {
      verification: {
        status: 'needs_review',
        claims: [
          { kind: 'point', sectionIndex: 0, status: 'partial', removed: false },
          { kind: 'point', sectionIndex: 1, status: 'supported', removed: false },
          { kind: 'point', sectionIndex: 2, status: 'unverified', removed: false },
          { kind: 'point', sectionIndex: 3, status: 'unsupported', removed: false },
        ],
      },
    }
    assert.equal(chunkVerification(needsReview, 'section', 0).status, 'partial')
    assert.equal(chunkVerification(needsReview, 'section', 1).status, 'verified')
    assert.equal(chunkVerification(needsReview, 'section', 2).status, 'unverified')
    assert.equal(chunkVerification(needsReview, 'section', 3).status, 'unsupported')
  } finally { cleanup(ctx) }
})

test('模型失败、超时、空输出、冲突与依据不足状态清晰', async () => {
  const ctx = makeDataset()
  try {
    ctx.index.sync(ctx.store)
    const throwing = { async complete() { throw new Error('连接被重置') } }
    const failed = await new KbAsker({ index: ctx.index, analyzer: throwing }).ask({ question: '依赖数组决定什么？' })
    assert.equal(failed.ok, false)
    assert.equal(failed.status, 'failed')
    assert.match(failed.message, /模型调用失败/)

    const hanging = { async complete() { return new Promise(() => {}) } }
    const started = Date.now()
    const timedOut = await new KbAsker({ index: ctx.index, analyzer: hanging, timeoutMs: 80 }).ask({ question: '依赖数组决定什么？' })
    assert.equal(timedOut.ok, false)
    assert.equal(timedOut.status, 'failed')
    assert.match(timedOut.message, /超时/)
    assert.ok(Date.now() - started < 3000)

    const empty = scriptedAnalyzer('   ')
    const emptyResult = await new KbAsker({ index: ctx.index, analyzer: empty }).ask({ question: '依赖数组决定什么？' })
    assert.equal(emptyResult.status, 'failed')
    assert.match(emptyResult.message, /引用校验/)

    const noAnalyzer = await new KbAsker({ index: ctx.index, analyzer: null }).ask({ question: '依赖数组决定什么？' })
    assert.equal(noAnalyzer.ok, false)
    assert.equal(noAnalyzer.status, 'model_unavailable')

    // 冲突必须分别引用两个不同来源。
    const conflictSingle = scriptedAnalyzer(JSON.stringify({ answer: '两种说法冲突 [1]。', cited: [1], conflict: true }))
    const c1 = await new KbAsker({ index: ctx.index, analyzer: conflictSingle }).ask({ question: '依赖数组决定什么？' })
    assert.equal(c1.status, 'failed', '声称冲突却只引用一个来源应被拒绝')

    const conflictBoth = scriptedAnalyzer(JSON.stringify({
      answer: 'React 笔记说依赖数组决定 effect 重新执行 [1]；Python 笔记强调先检查数据质量 [2]。',
      cited: [1, 2], conflict: true, insufficient: false,
    }))
    const c2 = await new KbAsker({ index: ctx.index, analyzer: conflictBoth }).ask({ question: '依赖数组和数据分析有什么关系？' })
    assert.equal(c2.status, 'answered')
    assert.equal(c2.conflict, true)
    assert.equal(c2.sources.length, 2)
    assert.match(conflictBoth.state.prompts[0], /不同笔记说法不一致时分别引用/)

    const insufficient = scriptedAnalyzer(JSON.stringify({
      answer: '现有笔记里没有足够依据说明二者的直接关系。', cited: [], insufficient: true, conflict: false,
    }))
    const ins = await new KbAsker({ index: ctx.index, analyzer: insufficient }).ask({ question: '依赖数组和数据分析有什么关系？' })
    assert.equal(ins.status, 'insufficient_answer')
    assert.equal(ins.insufficient, true)
    assert.deepEqual(ins.sources, [])
  } finally { cleanup(ctx) }
})

test('后台 API：/api/ask、索引状态、请求校验与不修改用户笔记', async (t) => {
  const ctx = makeDataset()
  ctx.index.close()
  ctx.store.close()
  const daemon = new CourseTraceDaemon({
    dataDir: join(ctx.base, 'data'), libraryDir: join(ctx.base, 'lib'), appPort: 8799,
    observationEnabled: false, transcription: 'off', askTimeoutMs: 30000,
  })
  t.after(async () => {
    try { await daemon.stop() } catch { /* ignore */ }
    removeTemp(ctx.base)
  })
  const { url } = await daemon.start()
  assert.match(url, /^http:\/\/127\.0\.0\.1:/)
  const beforeNotes = daemon.store.db.prepare('SELECT video_id, note, evidence, updated_at FROM notes ORDER BY video_id').all()
  const beforeDocuments = daemon.store.db.prepare('SELECT COUNT(*) AS n FROM documents').get().n

  const forbidden = await fetch(url + '/api/ask', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question: '依赖数组' }) })
  assert.equal(forbidden.status, 403)
  const tooLong = await fetch(url + '/api/ask', { method: 'POST', headers: HEADERS, body: JSON.stringify({ question: '问'.repeat(501) }) })
  assert.equal(tooLong.status, 400)
  const tooShort = await fetch(url + '/api/ask', { method: 'POST', headers: HEADERS, body: JSON.stringify({ question: '?' }) })
  assert.equal(tooShort.status, 400)

  const fake = scriptedAnalyzer(JSON.stringify({ answer: '依赖数组决定 effect 何时重新执行 [1]。', cited: [1], conflict: false, insufficient: false }))
  daemon.analyzer = fake
  daemon.service.analyzer = fake
  const res = await fetch(url + '/api/ask', {
    method: 'POST', headers: HEADERS,
    body: JSON.stringify({ question: '我之前在哪节课看过依赖数组？', history: [{ question: '我学过 Hooks 吗', answer: '学过 [1]' }] }),
  })
  assert.equal(res.status, 200)
  const data = await res.json()
  assert.equal(data.ok, true)
  assert.equal(data.status, 'answered')
  assert.equal(data.sources.length, 1)
  assert.equal(data.sources[0].videoId, 'BV1:1101')
  assert.equal(data.sources[0].sectionIndex, 0)
  assert.ok([10000, 60000].includes(data.sources[0].timeMs))
  assert.equal(data.sources[0].verificationLabel, '证据已核验')
  assert.match(fake.state.prompts[0], /上一轮对话/)
  assert.match(fake.state.prompts[0], /我学过 Hooks 吗/)
  // 只发送检索到的片段，不发送无关笔记全文（旧笔记里的 Python 内容不应出现在依赖数组问题中）。
  assert.ok(!fake.state.prompts[0].includes('先检查数据质量'), '无关笔记内容不应被发给模型')

  // 索引文件位于本地 data 目录，不在课程库/资料目录里。
  assert.ok(existsSync(join(ctx.base, 'data', 'kb-index.sqlite')))
  const libFiles = existsSync(join(ctx.base, 'lib')) ? readdirSync(join(ctx.base, 'lib')) : []
  assert.ok(!libFiles.some((f) => /kb-index|sqlite/.test(f)), '检索索引不能被写进课程库')

  const status = await (await fetch(url + '/api/kb/status')).json()
  assert.equal(status.ok, true)
  assert.equal(status.kb.notes, 2)
  assert.ok(status.kb.chunks >= 6)
  assert.ok(status.kb.indexedAt)
  const state = await (await fetch(url + '/api/state')).json()
  assert.equal(state.kb.notes, 2)

  const rebuilt = await fetch(url + '/api/kb/rebuild', { method: 'POST', headers: HEADERS, body: '{}' })
  assert.equal(rebuilt.status, 200)
  assert.equal((await rebuilt.json()).ok, true)

  // 删除笔记后，下一次提问的检索与来源不能引用已删除笔记。
  daemon.store.db.prepare('DELETE FROM notes WHERE video_id = ?').run('BV1:1101')
  const afterDelete = await (await fetch(url + '/api/ask', {
    method: 'POST', headers: HEADERS, body: JSON.stringify({ question: '依赖数组决定什么？' }),
  })).json()
  assert.ok(!afterDelete.sources.some((s) => s.videoId === 'BV1:1101'), '已删除笔记不能被回答引用')
  assert.equal(Number(daemon.kb.db.prepare('SELECT COUNT(*) AS n FROM kb_chunks WHERE video_id = ?').get('BV1:1101').n), 0)

  // 问答不改动用户笔记/证据，也不产生新文档。
  const afterNotes = daemon.store.db.prepare('SELECT video_id, note, evidence, updated_at FROM notes ORDER BY video_id').all()
  assert.equal(JSON.stringify(afterNotes.map((r) => [r.video_id, r.note, r.evidence])), JSON.stringify(beforeNotes.filter((r) => r.video_id !== 'BV1:1101').map((r) => [r.video_id, r.note, r.evidence])))
  assert.equal(daemon.store.db.prepare('SELECT COUNT(*) AS n FROM documents').get().n, beforeDocuments)

  daemon.analyzer = null
  const noModel = await (await fetch(url + '/api/ask', { method: 'POST', headers: HEADERS, body: JSON.stringify({ question: '数据分析先做什么？' }) })).json()
  assert.equal(noModel.ok, false)
  assert.equal(noModel.status, 'model_unavailable')
})

test('页面包含知识库问答入口与来源跳转逻辑', () => {
  const html = readFileSync(join(root, 'public', 'index.html'), 'utf8')
  const app = readFileSync(join(root, 'public', 'app.js'), 'utf8')
  for (const id of ['askPanel', 'askForm', 'askInput', 'askSubmit', 'askThread', 'askError', 'askBadge']) {
    if (id === 'askPanel') assert.match(html, /class="panel ask-panel"/)
    else assert.match(html, new RegExp(`id="${id}"`))
  }
  assert.match(app, /openAskSource/)
  assert.match(app, /source-card/)
  assert.match(app, /askHistory\.slice\(-3\)/)
  assert.match(app, /api\/ask/)
  assert.match(app, /sectionIndex/)
  const css = readFileSync(join(root, 'public', 'style.css'), 'utf8')
  assert.match(css, /\.ask-panel/)
  assert.match(css, /\.source-card/)
})
