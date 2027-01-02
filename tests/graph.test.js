import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { TraceStore } from '../lib/db.js'
import { KnowledgeGraph, RELATION_TYPES, conceptKey, cleanConceptName } from '../lib/graph.js'
import { GraphBuilder, validateExtraction } from '../lib/graph-builder.js'
import { KbIndex } from '../lib/kb.js'
import { KbAsker } from '../lib/ask.js'
import { CourseTraceDaemon } from '../lib/daemon.js'
import { root, tempRoot, removeTemp } from './helpers.js'

const HEADERS = { 'Content-Type': 'application/json', 'X-CourseTrace': '1' }
const GRAPH_PROMPT = '请从下面这一节课程笔记中抽取'

function seedSubject(store, id, name, keywords = []) {
  return store.insertSubject({ id, name, aliases: [], keywords, createdAt: 1, updatedAt: 1 })
}

function seedNote(store, { videoId, bvid = 'BV1', cid = '1', title, part = '', subjectId, evidence, note, createdAt = 1000, tags = [] }) {
  if (store.getVideo(videoId)) {
    store.updateVideo(videoId, { title, part, subjectId, metadata: { tags } })
  } else {
    store.insertVideo({ id: videoId, bvid, cid, page: 1, part, title, subjectId, url: `https://www.bilibili.com/video/${bvid}/?p=1`, createdAt, metadata: { tags } })
  }
  store.saveNote({ videoId, subjectId, note, evidence })
}

function verifiedNote(sections, extra = {}) {
  return {
    summary: extra.summary || '本课讲解核心概念。',
    takeaways: extra.takeaways || ['理解核心概念。'],
    keywords: extra.keywords || ['React Hooks', '依赖数组'],
    sections,
    pitfalls: [], audienceInsights: [], reviewQuestions: [],
    verification: extra.verification ?? {
      status: 'verified', checkedAt: 1, summary: { total: sections.length },
      claims: sections.map((s, i) => ({ kind: 'point', sectionIndex: i, status: 'supported', removed: false, evidenceIds: s.points[0]?.evidenceIds || [] })),
    },
  }
}

function reactFixture(store) {
  seedSubject(store, 'sub_front', '前端开发', ['React', 'Hooks'])
  seedNote(store, {
    videoId: 'BV1:1101', bvid: 'BV1', cid: '1101', title: 'React Hooks 实战', part: '基础', subjectId: 'sub_front',
    evidence: [
      { id: 'T1', kind: 'transcript', text: '依赖数组决定 effect 何时重新执行。', timeMs: 60000, toMs: 65000 },
      { id: 'T2', kind: 'transcript', text: 'Hook 让函数组件可以复用状态逻辑。', timeMs: 10000, toMs: 15000 },
    ],
    note: verifiedNote([
      { title: '依赖数组', points: [{ text: '依赖数组决定 effect 何时重新执行。', evidenceIds: ['T1'] }], extensions: [] },
      { title: 'React Hooks', points: [{ text: 'Hook 让函数组件可以复用状态逻辑。', evidenceIds: ['T2'] }], extensions: [] },
    ]),
  })
}

function fakeModel(handler) {
  const notes = []
  return {
    calls: 0,
    prompts: notes,
    async complete({ prompt }) {
      this.calls += 1
      notes.push(prompt)
      return handler(prompt, this.calls)
    },
  }
}

function newGraphEnv() {
  const base = tempRoot('graph')
  const store = new TraceStore(join(base, 'data', 'coursetrace.db'))
  const graph = new KnowledgeGraph(join(base, 'data', 'knowledge-graph.sqlite'))
  return { base, store, graph }
}

function cleanup(env) {
  try { env.graph?.close() } catch { /* ignore */ }
  try { env.store?.close() } catch { /* ignore */ }
  removeTemp(env.base)
}

test('从笔记抽取概念、别名、关系，证据时间与核验状态可追溯', async () => {
  const env = newGraphEnv()
  try {
    reactFixture(env.store)
    const model = fakeModel(() => JSON.stringify({
      concepts: [
        { name: '依赖数组', aliases: ['依赖列表', 'dependency array'], definition: '决定 effect 何时重新执行的数组', sectionIndex: 0, evidenceIds: ['T1'] },
        { name: 'React Hooks', aliases: ['Hooks'], definition: '在函数组件中复用状态逻辑的机制', sectionIndex: 1, evidenceIds: ['T2'] },
      ],
      relations: [
        { from: 'React Hooks', to: '依赖数组', type: 'related', description: 'Hooks 副作用常用依赖数组', basis: 'explicit', quote: '依赖数组决定 effect 何时重新执行', sectionIndex: 0, evidenceIds: ['T1'], confidence: 'high' },
        { from: '依赖数组', to: 'React Hooks', type: 'prerequisite', description: '读懂依赖数组是学习 Hooks 副作用的基础', basis: 'inferred', quote: '', sectionIndex: 0, evidenceIds: ['T1'], confidence: 'high' },
      ],
    }))
    const builder = new GraphBuilder({ store: env.store, graph: env.graph, analyzer: model })
    const result = await builder.build()
    assert.equal(result.updated, 1)
    assert.equal(result.alreadyUpToDate, false)
    assert.match(model.prompts[0], /课程：React Hooks 实战 · 基础/)
    assert.match(model.prompts[0], /\[T1\].*依赖数组决定 effect 何时重新执行/)
    assert.match(model.prompts[0], /prerequisite：from 是 to 的先修/)
    assert.equal(model.calls, 1)

    const found = env.graph.searchConcepts('dependency array')
    assert.equal(found.length, 1)
    assert.equal(found[0].name, '依赖数组')
    assert.ok(found[0].aliases.includes('依赖列表'))
    assert.ok(found[0].aliases.includes('dependency array'))

    const concept = env.graph.getConcept(found[0].id)
    assert.equal(concept.definition, '决定 effect 何时重新执行的数组')
    assert.equal(concept.verificationStatus, 'verified')
    assert.equal(concept.verificationLabel, '证据已核验')
    assert.match(concept.firstSeen.lessonTitle, /React Hooks 实战/)
    const source = concept.sources.find((s) => s.sectionIndex === 0)
    assert.ok(source)
    assert.equal(source.videoId, 'BV1:1101')
    assert.equal(source.sectionTitle, '依赖数组')
    assert.equal(source.timeMs, 60000)
    assert.deepEqual(source.evidenceIds, ['T1'])
    assert.match(source.quote, /依赖数组/)
    assert.equal(source.verificationLabel, '证据已核验')

    const explicit = concept.edges.find((e) => e.type === 'related')
    assert.ok(explicit)
    assert.equal(explicit.origin, 'explicit')
    assert.equal(explicit.originLabel, '笔记明确提到')
    assert.equal(explicit.confidence, 'high')
    assert.equal(explicit.verificationStatus, 'verified')
    assert.equal(explicit.quote, '依赖数组决定 effect 何时重新执行')
    assert.equal(explicit.source.videoId, 'BV1:1101')
    assert.equal(explicit.source.sectionIndex, 0)
    assert.equal(explicit.source.timeMs, 60000)
    assert.deepEqual(explicit.evidenceIds, ['T1'])

    const inferred = concept.edges.find((e) => e.type === 'prerequisite')
    assert.ok(inferred)
    assert.equal(inferred.origin, 'inferred')
    assert.equal(inferred.originLabel, 'AI 推断')
    assert.equal(inferred.confidence, 'medium', 'AI 推断的关系不能标为高置信')
    assert.equal(inferred.verificationStatus, 'unverified')
    assert.match(inferred.verificationLabel, /AI 推断/)
    assert.equal(inferred.quote, '')
    assert.equal(inferred.sentence, '依赖数组 是 React Hooks 的先修（先学 依赖数组，再学 React Hooks）')
    assert.equal(concept.occurrenceCount, 1)
    assert.equal(env.graph.stats().edges, 2)
  } finally { cleanup(env) }
})

test('跨笔记合并同概念别名，不误合并同名不同义并记录合并候选', async () => {
  const env = newGraphEnv()
  try {
    seedSubject(env.store, 'sub_front', '前端开发')
    seedSubject(env.store, 'sub_fruit', '水果营养')
    seedSubject(env.store, 'sub_phone', '手机科技')
    const conceptOutput = (name, aliases, definition) => JSON.stringify({
      concepts: [{ name, aliases, definition, sectionIndex: 0, evidenceIds: ['T1'] }],
      relations: [],
    })
    seedNote(env.store, {
      videoId: 'BV1:1', title: 'React Hooks 一', subjectId: 'sub_front',
      evidence: [{ id: 'T1', kind: 'transcript', text: '依赖数组决定副作用执行时机。', timeMs: 1000 }],
      note: verifiedNote([{ title: '依赖数组', points: [{ text: '依赖数组决定副作用执行时机。', evidenceIds: ['T1'] }] }]),
    })
    seedNote(env.store, {
      videoId: 'BV1:2', title: 'React Hooks 二', subjectId: 'sub_front',
      evidence: [{ id: 'T1', kind: 'transcript', text: '依赖列表同样决定副作用执行时机。', timeMs: 2000 }],
      note: verifiedNote([{ title: '依赖数组', points: [{ text: '依赖列表同样决定副作用执行时机。', evidenceIds: ['T1'] }] }]),
    })
    seedNote(env.store, {
      videoId: 'BV2:1', title: '水果基础', subjectId: 'sub_fruit',
      evidence: [{ id: 'T1', kind: 'transcript', text: '苹果是一种常见水果，富含维生素和膳食纤维。', timeMs: 3000 }],
      note: verifiedNote([{ title: '苹果', points: [{ text: '苹果是一种常见水果，富含维生素和膳食纤维。', evidenceIds: ['T1'] }] }]),
    })
    seedNote(env.store, {
      videoId: 'BV3:1', title: '智能手机入门', subjectId: 'sub_phone',
      evidence: [{ id: 'T1', kind: 'transcript', text: '苹果是智能手机品牌，主打 iOS 系统与生态。', timeMs: 4000 }],
      note: verifiedNote([{ title: '苹果', points: [{ text: '苹果是智能手机品牌，主打 iOS 系统与生态。', evidenceIds: ['T1'] }] }]),
    })
    const model = fakeModel((prompt) => {
      if (prompt.includes('水果营养')) return conceptOutput('苹果', [], '一种常见水果，富含维生素和膳食纤维')
      if (prompt.includes('手机科技')) return conceptOutput('苹果', [], '智能手机品牌，主打 iOS 系统与生态')
      if (prompt.includes('React Hooks 二')) return conceptOutput('依赖数组', ['依赖列表'], '决定副作用执行时机的数组')
      return conceptOutput('依赖数组', ['deps'], '决定副作用执行时机的数组')
    })
    const builder = new GraphBuilder({ store: env.store, graph: env.graph, analyzer: model })
    const result = await builder.build()
    assert.equal(result.updated, 4)
    assert.equal(model.calls, 4)

    const deps = env.graph.searchConcepts('依赖数组')
    assert.equal(deps.length, 1, '同名且有明确别名的同一概念应跨笔记合并')
    assert.equal(deps[0].occurrenceCount, 2)
    assert.equal(deps[0].videoCount, 2)
    assert.ok(deps[0].aliases.includes('deps'))
    assert.ok(deps[0].aliases.includes('依赖列表'))
    const depsDetail = env.graph.getConcept(deps[0].id)
    assert.deepEqual(new Set(depsDetail.sources.map((s) => s.videoId)), new Set(['BV1:1', 'BV1:2']))

    const apples = env.graph.searchConcepts('苹果')
    assert.equal(apples.length, 2, '同名但定义差异大且属于不同学科的概念不能强行合并')
    assert.notEqual(apples[0].id, apples[1].id)
    assert.deepEqual(new Set(apples.flatMap((n) => n.subjects)), new Set(['水果营养', '手机科技']))
    const candidates = env.graph.mergeCandidates()
    assert.equal(candidates.length, 1)
    assert.equal(candidates[0].key, conceptKey('苹果'))
    assert.equal(candidates[0].nodes.length, 2)
    assert.match(candidates[0].reason, /未自动合并/)
    env.graph.ignore({ kind: 'merge', key: candidates[0].key })
    assert.equal(env.graph.mergeCandidates().length, 0, '被忽略的合并候选不再提示')
    assert.equal(env.graph.searchConcepts('苹果').length, 2, '忽略候选不会删除概念节点')
    env.graph.ignore({ kind: 'merge', key: candidates[0].key, ignored: false })
    assert.equal(env.graph.mergeCandidates().length, 1)
  } finally { cleanup(env) }
})

test('只接受有证据的概念与关系，AI 推断标识正确，旧笔记来源标注尚未核验', async () => {
  const env = newGraphEnv()
  try {
    seedSubject(env.store, 'sub_front', '前端开发')
    seedNote(env.store, {
      videoId: 'BV1:1101', title: 'React Hooks 实战', subjectId: 'sub_front',
      evidence: [
        { id: 'T1', kind: 'transcript', text: '依赖数组决定 effect 何时重新执行。', timeMs: 60000 },
        { id: 'T2', kind: 'transcript', text: 'Hook 让函数组件可以复用状态逻辑。', timeMs: 10000 },
      ],
      note: {
        summary: '本课讲解 React Hooks 与依赖数组。', takeaways: ['理解依赖数组。'], keywords: ['React Hooks', '依赖数组'],
        sections: [
          { title: '依赖数组', points: [{ text: '依赖数组决定 effect 何时重新执行。', evidenceIds: ['T1'] }], extensions: [] },
          { title: 'React Hooks', points: [{ text: 'Hook 让函数组件可以复用状态逻辑。', evidenceIds: ['T2'] }], extensions: [] },
        ],
        pitfalls: [], audienceInsights: [], reviewQuestions: [],
        // 旧笔记没有 verification 字段。
      },
    })
    const model = fakeModel(() => JSON.stringify({
      concepts: [
        { name: '依赖数组', aliases: ['依赖列表'], definition: '控制副作用执行时机的数组', sectionIndex: 0, evidenceIds: ['T1'] },
        { name: '量子隧穿', definition: '资料里根本不存在的概念', sectionIndex: 0, evidenceIds: ['T1'] },
        { name: 'Hook', definition: '使用不存在的证据编号', sectionIndex: 1, evidenceIds: ['T999'] },
      ],
      relations: [
        { from: '依赖数组', to: 'React Hooks', type: 'part_of', description: '编造引文的显式关系', basis: 'explicit', quote: '这句话不在资料里', sectionIndex: 0, evidenceIds: ['T1'], confidence: 'high' },
        { from: '依赖数组', to: '量子隧穿', type: 'related', description: '指向不存在概念', basis: 'inferred', quote: '', sectionIndex: 0, evidenceIds: ['T1'], confidence: 'medium' },
        { from: '依赖数组', to: '依赖数组', type: 'related', description: '自环', basis: 'inferred', quote: '', sectionIndex: 0, evidenceIds: ['T1'], confidence: 'low' },
        { from: '依赖数组', to: 'React Hooks', type: 'part_of', description: '依赖数组是 Hooks 副作用讲解的组成部分', basis: 'explicit', quote: '依赖数组决定 effect 何时重新执行', sectionIndex: 0, evidenceIds: ['T1'], confidence: 'high' },
        { from: 'React Hooks', to: '依赖数组', type: 'related', description: '使用伪造证据编号', basis: 'inferred', quote: '', sectionIndex: 0, evidenceIds: ['T999'], confidence: 'high' },
        { from: 'React Hooks', to: '依赖数组', type: 'related', description: 'AI 推断二者常一起使用', basis: 'inferred', quote: '', sectionIndex: 0, evidenceIds: ['T2'], confidence: 'high' },
      ],
    }))
    await new GraphBuilder({ store: env.store, graph: env.graph, analyzer: model }).build()
    const stats = env.graph.stats()
    assert.equal(stats.nodes, 2, '只有资料中真实出现且有有效证据的概念进入图谱')
    assert.equal(stats.edges, 2, '伪造引文、伪造证据编号、自环和不存在概念的边都应被拒绝')
    assert.equal(env.graph.searchConcepts('量子隧穿').length, 0)
    assert.equal(env.graph.searchConcepts('Hook').filter((n) => n.name === 'Hook').length, 0)

    const deps = env.graph.searchConcepts('依赖数组')[0]
    assert.equal(deps.verificationStatus, 'unverified', '旧笔记没有 verification 时必须标为尚未核验')
    assert.equal(deps.verificationLabel, '尚未核验')
    const detail = env.graph.getConcept(deps.id)
    const explicit = detail.edges.find((e) => e.origin === 'explicit')
    assert.ok(explicit)
    assert.equal(explicit.type, 'part_of')
    assert.equal(explicit.verificationStatus, 'unverified', '未核验笔记上的显式关系不能显示为已核验')
    assert.equal(explicit.verificationLabel, '尚未核验')
    assert.equal(explicit.sentence, '依赖数组 是 React Hooks 的组成部分')
    const inferred = detail.edges.find((e) => e.origin === 'inferred')
    assert.ok(inferred)
    assert.equal(inferred.confidence, 'medium')
    assert.equal(inferred.verificationStatus, 'unverified')
    assert.match(inferred.verificationLabel, /AI 推断/)
  } finally { cleanup(env) }
})

test('先修关系方向固定，反向较弱关系会被已有方向替换而不是同时保留', async () => {
  const env = newGraphEnv()
  try {
    seedSubject(env.store, 'sub_cs', '计算机基础')
    seedNote(env.store, {
      videoId: 'BV1:1', title: '基础与进阶', subjectId: 'sub_cs',
      evidence: [
        { id: 'T1', kind: 'transcript', text: '先学基础概念，再学进阶概念。', timeMs: 1000 },
        { id: 'T2', kind: 'transcript', text: '进阶概念需要基础概念。', timeMs: 2000 },
      ],
      note: verifiedNote([
        { title: '基础概念', points: [{ text: '先学基础概念，再学进阶概念。', evidenceIds: ['T1'] }], extensions: [] },
        { title: '进阶概念', points: [{ text: '进阶概念需要基础概念。', evidenceIds: ['T2'] }], extensions: [] },
      ]),
    })
    assert.match(RELATION_TYPES.prerequisite.sentence('A', 'B'), /A 是 B 的先修/)
    assert.match(RELATION_TYPES.part_of.sentence('A', 'B'), /A 是 B 的组成部分/)
    const model = fakeModel(() => JSON.stringify({
      concepts: [],
      relations: [
        // 先给一个反向的 AI 推断，再给一个方向正确的明确关系。
        { from: '进阶概念', to: '基础概念', type: 'prerequisite', description: 'AI 猜测的反向先修', basis: 'inferred', quote: '', sectionIndex: 1, evidenceIds: ['T2'], confidence: 'medium' },
        { from: '基础概念', to: '进阶概念', type: 'prerequisite', description: '先学基础概念，再学进阶概念', basis: 'explicit', quote: '先学基础概念，再学进阶概念', sectionIndex: 0, evidenceIds: ['T1'], confidence: 'high' },
      ],
    }))
    await new GraphBuilder({ store: env.store, graph: env.graph, analyzer: model }).build()
    assert.equal(env.graph.stats().edges, 1, '同一对概念的同类型先修关系不能同时存在两个方向')
    const base = env.graph.searchConcepts('基础概念')[0]
    const adv = env.graph.searchConcepts('进阶概念')[0]
    const baseDetail = env.graph.getConcept(base.id)
    const edge = baseDetail.edges.find((e) => e.type === 'prerequisite')
    assert.ok(edge)
    assert.equal(edge.fromNodeId, base.id)
    assert.equal(edge.toNodeId, adv.id)
    assert.equal(edge.direction, 'out')
    assert.equal(edge.origin, 'explicit')
    assert.equal(edge.originLabel, '笔记明确提到')
    assert.equal(edge.sentence, '基础概念 是 进阶概念 的先修（先学 基础概念，再学 进阶概念）')
    const advDetail = env.graph.getConcept(adv.id)
    const incoming = advDetail.edges.find((e) => e.type === 'prerequisite')
    assert.equal(incoming.direction, 'in')
    assert.equal(incoming.fromNodeId, base.id)
    assert.equal(env.graph.db.prepare("SELECT COUNT(*) AS n FROM edges WHERE type = 'prerequisite'").get().n, 1)
  } finally { cleanup(env) }
})

test('图谱增量构建、重新整理与删除笔记后清理旧节点和关系', async () => {
  const env = newGraphEnv()
  try {
    seedSubject(env.store, 'sub_front', '前端开发')
    seedSubject(env.store, 'sub_py', 'Python 数据分析')
    const initialNote = verifiedNote([
      { title: '依赖数组', points: [{ text: '依赖数组决定 effect 何时重新执行。', evidenceIds: ['T1'] }], extensions: [] },
      { title: '状态复用', points: [{ text: 'Hook 复用状态逻辑。', evidenceIds: ['T2'] }], extensions: [] },
    ])
    seedNote(env.store, {
      videoId: 'BV1:1', title: 'React Hooks 实战', subjectId: 'sub_front',
      evidence: [
        { id: 'T1', kind: 'transcript', text: '依赖数组决定 effect 何时重新执行。', timeMs: 1000 },
        { id: 'T2', kind: 'transcript', text: 'Hook 复用状态逻辑。', timeMs: 2000 },
      ],
      note: initialNote,
    })
    seedNote(env.store, {
      videoId: 'BV2:1', title: 'Python 数据分析', subjectId: 'sub_py',
      evidence: [{ id: 'T1', kind: 'transcript', text: '数据清洗先处理缺失值。', timeMs: 3000 }],
      note: verifiedNote([{ title: '数据清洗', points: [{ text: '数据清洗先处理缺失值。', evidenceIds: ['T1'] }], extensions: [] }], { keywords: ['数据清洗'] }),
    })
    const model = fakeModel((prompt) => {
      if (prompt.includes('新概念甲')) {
        return JSON.stringify({
          concepts: [{ name: '新概念甲', aliases: [], definition: '新整理的要点', sectionIndex: 0, evidenceIds: ['T1'] }],
          relations: [],
        })
      }
      if (prompt.includes('数据清洗')) {
        return JSON.stringify({
          concepts: [{ name: '数据清洗', aliases: [], definition: '先处理缺失值', sectionIndex: 0, evidenceIds: ['T1'] }],
          relations: [],
        })
      }
      return JSON.stringify({
        concepts: [],
        relations: [{ from: '依赖数组', to: '状态复用', type: 'prerequisite', description: '先理解依赖数组', basis: 'explicit', quote: '依赖数组决定 effect 何时重新执行', sectionIndex: 0, evidenceIds: ['T1'], confidence: 'high' }],
      })
    })
    const builder = new GraphBuilder({ store: env.store, graph: env.graph, analyzer: model })
    const first = await builder.build()
    assert.equal(first.updated, 2)
    assert.equal(model.calls, 2)
    assert.equal(env.graph.stats().nodes, 3)
    assert.equal(env.graph.stats().edges, 1)
    assert.ok(env.graph.searchConcepts('依赖数组').length === 1)
    assert.ok(env.graph.searchConcepts('数据清洗').length === 1)

    const second = await builder.build()
    assert.equal(second.updated, 0)
    assert.equal(second.alreadyUpToDate, true)
    assert.equal(model.calls, 2, '内容哈希未变化的笔记不应再次调用模型')
    const plan1 = env.graph.planNotes(env.store)
    assert.equal(plan1.added.length + plan1.changed.length + plan1.deleted.length, 0)

    // 重新整理笔记一：旧概念和旧关系必须被清理。
    seedNote(env.store, {
      videoId: 'BV1:1', title: 'React Hooks 实战', subjectId: 'sub_front',
      evidence: [{ id: 'T1', kind: 'transcript', text: '新概念甲用于整理状态。', timeMs: 4000 }],
      note: verifiedNote([{ title: '新概念甲', points: [{ text: '新概念甲用于整理状态。', evidenceIds: ['T1'] }], extensions: [] }], { keywords: ['新概念甲'] }),
    })
    const plan2 = env.graph.planNotes(env.store)
    assert.equal(plan2.changed.length, 1)
    const third = await builder.build()
    assert.equal(third.updated, 1)
    assert.equal(model.calls, 3)
    assert.equal(env.graph.searchConcepts('依赖数组').length, 0, '重新整理后旧概念不能留在图谱中')
    assert.equal(env.graph.searchConcepts('状态复用').length, 0)
    assert.ok(env.graph.searchConcepts('新概念甲').length === 1)
    assert.equal(env.graph.stats().edges, 0, '旧笔记的关系应随旧内容一起清理')
    assert.equal(env.graph.stats().nodes, 2)

    // 删除笔记二：增量构建时移除其来源，孤儿节点和关系一并清理。
    env.store.db.prepare('DELETE FROM notes WHERE video_id = ?').run('BV2:1')
    const plan3 = env.graph.planNotes(env.store)
    assert.deepEqual(plan3.deleted, ['BV2:1'])
    const fourth = await builder.build()
    assert.equal(fourth.updated, 0)
    assert.equal(fourth.removed, 1)
    assert.equal(env.graph.searchConcepts('数据清洗').length, 0)
    assert.equal(env.graph.stats().nodes, 1)
    assert.equal(env.graph.stats().processedNotes, 1)
  } finally { cleanup(env) }
})

test('构建失败保留上一次成功图谱，不影响原笔记和知识库检索', async () => {
  const env = newGraphEnv()
  try {
    reactFixture(env.store)
    seedSubject(env.store, 'sub_py', 'Python 数据分析')
    seedNote(env.store, {
      videoId: 'BV2:1', title: 'Python 数据分析', subjectId: 'sub_py',
      evidence: [{ id: 'T1', kind: 'transcript', text: '数据清洗先处理缺失值。', timeMs: 2000 }],
      note: verifiedNote([{ title: '数据清洗', points: [{ text: '数据清洗先处理缺失值。', evidenceIds: ['T1'] }], extensions: [] }], { keywords: ['数据清洗'] }),
    })
    const good = fakeModel((prompt) => JSON.stringify({
      concepts: [{ name: prompt.includes('Python') ? '数据清洗' : '依赖数组', aliases: [], definition: '已有定义', sectionIndex: 0, evidenceIds: ['T1'] }],
      relations: [],
    }))
    await new GraphBuilder({ store: env.store, graph: env.graph, analyzer: good }).build()
    const beforeStats = env.graph.stats()
    const beforeConcept = env.graph.searchConcepts('依赖数组')[0]
    assert.ok(beforeConcept)
    assert.equal(beforeStats.nodes, 3) // React 两个章节概念 + Python 一个章节概念
    const notesBefore = env.store.db.prepare('SELECT video_id, note, evidence FROM notes ORDER BY video_id').all()
    const kb = new KbIndex(join(env.base, 'data', 'kb-index.sqlite'))
    try {
      kb.sync(env.store)
      assert.ok(kb.search('依赖数组').results.length > 0)

      // 修改笔记触发需要更新，但模型调用失败/坏 JSON。
      seedNote(env.store, {
        videoId: 'BV1:1101', title: 'React Hooks 实战', subjectId: 'sub_front',
        evidence: [{ id: 'T1', kind: 'transcript', text: '新内容测试。', timeMs: 5000 }],
        note: verifiedNote([{ title: '新内容测试', points: [{ text: '新内容测试。', evidenceIds: ['T1'] }], extensions: [] }], { keywords: ['新内容测试'] }),
      })
      const modifiedNotes = env.store.db.prepare('SELECT video_id, note, evidence, updated_at FROM notes ORDER BY video_id').all()
      const bad = fakeModel(() => '这不是合法 JSON')
      const failing = new GraphBuilder({ store: env.store, graph: env.graph, analyzer: bad })
      await assert.rejects(() => failing.build(), /知识图谱抽取失败|JSON/)
      assert.equal(bad.calls, 2, '坏 JSON 会重试一次后使本次构建失败')
      const afterStats = env.graph.stats()
      assert.equal(afterStats.nodes, beforeStats.nodes, '构建失败时原有图谱节点必须保留')
      assert.equal(afterStats.edges, beforeStats.edges)
      assert.ok(afterStats.lastError.length > 0)
      assert.equal(env.graph.searchConcepts('依赖数组')[0].id, beforeConcept.id)
      assert.equal(env.graph.searchConcepts('新内容测试').length, 0)
      assert.equal(env.graph.planNotes(env.store).changed.length, 1, '失败后仍应标记该笔记需要更新')

      const afterNotes = env.store.db.prepare('SELECT video_id, note, evidence, updated_at FROM notes ORDER BY video_id').all()
      assert.equal(JSON.stringify(afterNotes), JSON.stringify(modifiedNotes), '构建失败不能改动原笔记和证据')
      assert.ok(kb.search('依赖数组').results.length > 0, '图谱构建失败不影响原有知识库索引检索')

      // 没有配置模型时给出明确错误并保留图谱。
      const noModel = new GraphBuilder({ store: env.store, graph: env.graph, analyzer: null })
      await assert.rejects(() => noModel.build(), /尚未配置可用的文字模型/)
      assert.equal(env.graph.stats().nodes, beforeStats.nodes)

      // 模型恢复后成功更新，并清除错误状态。
      const recovered = fakeModel(() => JSON.stringify({
        concepts: [{ name: '新内容测试', aliases: [], definition: '新定义', sectionIndex: 0, evidenceIds: ['T1'] }],
        relations: [],
      }))
      const ok = await new GraphBuilder({ store: env.store, graph: env.graph, analyzer: recovered }).build()
      assert.equal(ok.updated, 1)
      assert.equal(env.graph.stats().lastError, '')
      assert.equal(env.graph.searchConcepts('新内容测试').length, 1)
    } finally { kb.close() }
  } finally { cleanup(env) }
})

test('后台 API：图谱构建、状态、搜索、详情、忽略关系与删除清理，且不修改笔记', async (t) => {
  const base = tempRoot('graph-daemon')
  const store = new TraceStore(join(base, 'data', 'coursetrace.db'))
  const front = seedSubject(store, 'sub_front', '前端开发', ['React'])
  seedNote(store, {
    videoId: 'BV1:1101', bvid: 'BV1', cid: '1101', title: 'React Hooks 实战', part: '基础', subjectId: front.id,
    evidence: [
      { id: 'T1', kind: 'transcript', text: '依赖数组决定 effect 何时重新执行。', timeMs: 60000, toMs: 65000 },
      { id: 'T2', kind: 'transcript', text: 'Hook 让函数组件可以复用状态逻辑。', timeMs: 10000, toMs: 15000 },
    ],
    note: verifiedNote([
      { title: '依赖数组', points: [{ text: '依赖数组决定 effect 何时重新执行。', evidenceIds: ['T1'] }], extensions: [] },
      { title: 'React Hooks', points: [{ text: 'Hook 让函数组件可以复用状态逻辑。', evidenceIds: ['T2'] }], extensions: [] },
    ]),
  })
  store.close()

  const daemon = new CourseTraceDaemon({
    dataDir: join(base, 'data'), libraryDir: join(base, 'lib'), appPort: 8798,
    observationEnabled: false, transcription: 'off', graphTimeoutMs: 30000,
  })
  t.after(async () => {
    try { await daemon.stop() } catch { /* ignore */ }
    removeTemp(base)
  })
  const { url } = await daemon.start()
  assert.match(url, /^http:\/\/127\.0\.0\.1:/)
  const notesBefore = daemon.store.db.prepare('SELECT video_id, note, evidence, updated_at FROM notes ORDER BY video_id').all()
  const docsBefore = daemon.store.db.prepare('SELECT COUNT(*) AS n FROM documents').get().n
  let askMode = 'valid'
  const fake = {
    calls: [],
    async complete({ prompt }) {
      this.calls.push(prompt)
      if (prompt.includes(GRAPH_PROMPT)) {
        return JSON.stringify({
          concepts: [
            { name: '依赖数组', aliases: ['dependency array'], definition: '决定 effect 何时重新执行的数组', sectionIndex: 0, evidenceIds: ['T1'] },
            { name: 'React Hooks', aliases: ['Hooks'], definition: '复用状态逻辑的机制', sectionIndex: 1, evidenceIds: ['T2'] },
          ],
          relations: [
            { from: '依赖数组', to: 'React Hooks', type: 'related', description: 'Hooks 副作用使用依赖数组', basis: 'explicit', quote: '依赖数组决定 effect 何时重新执行', sectionIndex: 0, evidenceIds: ['T1'], confidence: 'high' },
            { from: '依赖数组', to: 'React Hooks', type: 'prerequisite', description: 'AI 推断：理解依赖数组有助于学习 Hooks', basis: 'inferred', quote: '', sectionIndex: 0, evidenceIds: ['T1'], confidence: 'medium' },
          ],
        })
      }
      if (prompt.includes('检索到的课程笔记片段')) {
        if (askMode === 'fabricate') return JSON.stringify({ answer: '这里是编造的引用 [9]。', cited: [9], conflict: false, insufficient: false })
        return JSON.stringify({ answer: '依赖数组决定 effect 何时重新执行 [1]。', cited: [1], conflict: false, insufficient: false })
      }
      throw new Error('unexpected prompt: ' + prompt.slice(0, 60))
    },
  }
  daemon.analyzer = fake
  daemon.service.analyzer = fake

  const before = await (await fetch(url + '/api/graph/status')).json()
  assert.equal(before.ok, true)
  assert.equal(before.graph.nodes, 0)
  assert.equal(before.graph.needsUpdate, true)

  const noHeader = await fetch(url + '/api/graph/build', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
  assert.equal(noHeader.status, 403)
  const started = await fetch(url + '/api/graph/build', { method: 'POST', headers: HEADERS, body: '{}' })
  assert.equal(started.status, 200)
  const startedJson = await started.json()
  assert.equal(startedJson.ok, true)
  assert.equal(startedJson.started, true)
  let status = null
  for (let i = 0; i < 80; i++) {
    await new Promise((r) => setTimeout(r, 100))
    status = await (await fetch(url + '/api/graph/status')).json()
    if (!status.graph.building) break
  }
  assert.equal(status.graph.building, false)
  assert.equal(status.graph.error, '')
  assert.ok(status.graph.nodes >= 2, JSON.stringify(status))
  assert.ok(status.graph.edges >= 2, JSON.stringify(status))
  assert.equal(status.graph.needsUpdate, false)
  assert.ok(status.graph.builtAt)
  assert.ok(existsSync(join(base, 'data', 'knowledge-graph.sqlite')))
  const libFiles = existsSync(join(base, 'lib')) ? readdirSync(join(base, 'lib')) : []
  assert.ok(!libFiles.some((f) => /knowledge-graph|sqlite/.test(f)), '图谱不能写进课程库')

  const search = await (await fetch(url + '/api/graph/search?q=' + encodeURIComponent('dependency array'))).json()
  assert.equal(search.ok, true)
  assert.equal(search.results.length, 1)
  assert.equal(search.results[0].name, '依赖数组')
  const conceptId = search.results[0].id
  const detail = await (await fetch(url + `/api/graph/concepts/${conceptId}`)).json()
  assert.equal(detail.ok, true)
  assert.equal(detail.concept.name, '依赖数组')
  assert.ok(detail.concept.sources.length >= 1)
  assert.equal(detail.concept.sources[0].videoId, 'BV1:1101')
  assert.equal(detail.concept.sources[0].sectionIndex, 0)
  assert.equal(detail.concept.sources[0].timeLabel, '1:00')
  assert.ok(detail.concept.edges.some((e) => e.origin === 'explicit'))
  assert.ok(detail.concept.edges.some((e) => e.origin === 'inferred' && /AI 推断/.test(e.verificationLabel)))

  const overview = await (await fetch(url + '/api/graph/overview')).json()
  assert.equal(overview.ok, true)
  assert.ok(overview.nodes.length >= 2)
  assert.ok(overview.edges.length >= 2)
  const edge = overview.edges.find((e) => e.type === 'prerequisite')
  assert.ok(edge)
  const ignoreNoHeader = await fetch(url + '/api/graph/ignore', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'edge', id: edge.id }) })
  assert.equal(ignoreNoHeader.status, 403)
  const ignored = await (await fetch(url + '/api/graph/ignore', { method: 'POST', headers: HEADERS, body: JSON.stringify({ kind: 'edge', id: edge.id, ignored: true }) })).json()
  assert.equal(ignored.ok, true)
  const afterIgnore = await (await fetch(url + `/api/graph/concepts/${conceptId}`)).json()
  assert.ok(!afterIgnore.concept.edges.some((e) => e.id === edge.id), '被忽略的关系不应出现在概念详情中')
  const overviewAfter = await (await fetch(url + '/api/graph/overview')).json()
  assert.ok(!overviewAfter.edges.some((e) => e.id === edge.id), '被忽略的关系不应出现在概览图中')
  assert.ok(overviewAfter.status.ignoredEdges >= 1)

  // 问答：别名扩展只在原检索无结果时生效，引用仍必须是实际检索到的笔记。
  askMode = 'valid'
  const askBody = JSON.stringify({ question: 'dependency array 是什么？' })
  const ask1 = await (await fetch(url + '/api/ask', { method: 'POST', headers: HEADERS, body: askBody })).json()
  assert.equal(ask1.ok, true, JSON.stringify(ask1))
  assert.equal(ask1.status, 'answered')
  assert.ok(ask1.expandedTerms.includes('依赖数组') || ask1.expandedTerms.some((t) => /依赖数组|React Hooks/.test(t)), JSON.stringify(ask1.expandedTerms))
  assert.equal(ask1.sources[0].videoId, 'BV1:1101')
  askMode = 'fabricate'
  const ask2 = await (await fetch(url + '/api/ask', { method: 'POST', headers: HEADERS, body: askBody })).json()
  assert.equal(ask2.ok, false)
  assert.equal(ask2.status, 'failed')
  assert.match(ask2.message, /不存在的来源编号/)
  assert.equal(ask2.answer, undefined, '查询扩展后仍不能绕过引用校验')

  const notesAfter = daemon.store.db.prepare('SELECT video_id, note, evidence, updated_at FROM notes ORDER BY video_id').all()
  assert.equal(JSON.stringify(notesAfter), JSON.stringify(notesBefore), '构建图谱和问答不能修改用户笔记')
  assert.equal(daemon.store.db.prepare('SELECT COUNT(*) AS n FROM documents').get().n, docsBefore)

  // 删除笔记后清理图谱引用。
  await daemon.deleteNote('BV1:1101')
  const afterDelete = await (await fetch(url + '/api/graph/overview')).json()
  assert.equal(afterDelete.nodes.length, 0)
  assert.equal(afterDelete.edges.length, 0)
  assert.equal(Number(daemon.graph.db.prepare('SELECT COUNT(*) AS n FROM node_sources').get().n), 0)
})

test('查询扩展使用图谱别名和明确相邻概念，但不放宽引用校验', async () => {
  const env = newGraphEnv()
  try {
    reactFixture(env.store)
    const model = fakeModel(() => JSON.stringify({
      concepts: [{ name: '依赖数组', aliases: ['dependency array'], definition: '控制副作用执行时机的数组', sectionIndex: 0, evidenceIds: ['T1'] }],
      relations: [{ from: '依赖数组', to: 'React Hooks', type: 'related', description: '常一起使用', basis: 'explicit', quote: '依赖数组决定 effect 何时重新执行', sectionIndex: 0, evidenceIds: ['T1'], confidence: 'medium' }],
    }))
    await new GraphBuilder({ store: env.store, graph: env.graph, analyzer: model }).build()
    const index = new KbIndex(join(env.base, 'data', 'kb-index.sqlite'))
    try {
      index.sync(env.store)
      const terms = env.graph.expandTerms('dependency array 怎么用')
      assert.ok(terms.includes('依赖数组'), '图谱别名应扩展出中文概念名')
      const asker = new KbAsker({
        index,
        analyzer: scriptedAsk('valid'),
        expandQuery: (q) => env.graph.expandTerms(q),
      })
      const original = index.search('dependency array 怎么用')
      assert.equal(original.results.length, 0, '未扩展时英文别名不会直接命中中文笔记')
      const answer = await asker.ask({ question: 'dependency array 怎么用' })
      assert.equal(answer.ok, true, JSON.stringify(answer))
      assert.equal(answer.status, 'answered')
      assert.ok(answer.expandedTerms.length > 0)
      assert.equal(answer.sources[0].videoId, 'BV1:1101')
      assert.equal(answer.sources[0].verificationLabel, '证据已核验')

      // 引用校验不能因扩展而放宽：伪造编号仍然失败。
      const bad = new KbAsker({
        index,
        analyzer: scriptedAsk('fabricate'),
        expandQuery: (q) => env.graph.expandTerms(q),
      })
      const rejected = await bad.ask({ question: 'dependency array 怎么用' })
      assert.equal(rejected.ok, false)
      assert.equal(rejected.status, 'failed')
      assert.match(rejected.message, /不存在的来源编号/)
      assert.equal(rejected.answer, undefined)
    } finally { index.close() }
  } finally { cleanup(env) }
})

function scriptedAsk(mode) {
  return {
    async complete() {
      if (mode === 'fabricate') return JSON.stringify({ answer: '编造来源 [7]。', cited: [7], conflict: false, insufficient: false })
      return JSON.stringify({ answer: '依赖数组决定 effect 何时重新执行 [1]。', cited: [1], conflict: false, insufficient: false })
    },
  }
}

test('图谱概览按学科汇总并支持按学科筛选，避免跨学科混成一张网图', async () => {
  const env = newGraphEnv()
  try {
    reactFixture(env.store)
    seedSubject(env.store, 'sub_math', '线性代数', ['矩阵', '行列式'])
    seedNote(env.store, {
      videoId: 'BV2:2201', bvid: 'BV2', cid: '2201', title: '线性代数基础', part: '第一讲', subjectId: 'sub_math',
      evidence: [
        { id: 'T1', kind: 'transcript', text: '矩阵是行列式运算的基础对象。', timeMs: 1000, toMs: 2000 },
        { id: 'T2', kind: 'transcript', text: '行列式由矩阵元素计算得到。', timeMs: 30000, toMs: 32000 },
      ],
      note: verifiedNote([
        { title: '矩阵', points: [{ text: '矩阵是行列式运算的基础对象。', evidenceIds: ['T1'] }], extensions: [] },
        { title: '行列式', points: [{ text: '行列式由矩阵元素计算得到。', evidenceIds: ['T2'] }], extensions: [] },
      ], { keywords: ['矩阵', '行列式'] }),
    })
    const model = fakeModel((prompt) => {
      if (prompt.includes('线性代数基础')) {
        return JSON.stringify({
          concepts: [
            { name: '矩阵', aliases: ['Matrix'], definition: '按行列排列的数表', sectionIndex: 0, evidenceIds: ['T1'] },
            { name: '行列式', aliases: ['Determinant'], definition: '由矩阵元素计算得到的标量', sectionIndex: 1, evidenceIds: ['T2'] },
          ],
          relations: [
            { from: '矩阵', to: '行列式', type: 'prerequisite', description: '先学矩阵再学行列式', basis: 'explicit', quote: '行列式由矩阵元素计算得到', sectionIndex: 1, evidenceIds: ['T2'], confidence: 'high' },
          ],
        })
      }
      return JSON.stringify({
        concepts: [
          { name: '依赖数组', aliases: ['dependency array'], definition: '决定 effect 何时重新执行的数组', sectionIndex: 0, evidenceIds: ['T1'] },
          { name: 'React Hooks', aliases: ['Hooks'], definition: '在函数组件中复用状态逻辑的机制', sectionIndex: 1, evidenceIds: ['T2'] },
        ],
        relations: [
          { from: 'React Hooks', to: '依赖数组', type: 'related', description: '常一起使用', basis: 'explicit', quote: '依赖数组决定 effect 何时重新执行', sectionIndex: 0, evidenceIds: ['T1'], confidence: 'high' },
        ],
      })
    })
    await new GraphBuilder({ store: env.store, graph: env.graph, analyzer: model }).build()

    const all = env.graph.overview({ limit: 120 })
    const front = all.subjects.find((s) => s.name === '前端开发')
    const math = all.subjects.find((s) => s.name === '线性代数')
    assert.ok(front && math, '概览应返回每个学科的汇总')
    assert.ok(front.nodes >= 2 && math.nodes >= 2)
    assert.ok(math.edges >= 1)
    assert.ok(math.topConcepts.some((c) => c.name === '矩阵'))
    assert.ok(all.nodes.some((n) => n.subjects.includes('前端开发')))
    assert.ok(all.nodes.some((n) => n.subjects.includes('线性代数')))

    const onlyMath = env.graph.overview({ subject: '线性代数', limit: 120 })
    assert.equal(onlyMath.subject, '线性代数')
    assert.ok(onlyMath.nodes.length >= 2)
    assert.ok(onlyMath.nodes.every((n) => n.subjects.includes('线性代数')), '学科筛选后只返回该学科概念')
    assert.ok(!onlyMath.nodes.some((n) => n.subjects.includes('前端开发')))
    assert.ok(onlyMath.edges.length >= 1 && onlyMath.edges.every((e) => onlyMath.nodes.some((n) => n.id === e.from) && onlyMath.nodes.some((n) => n.id === e.to)))
    assert.equal(onlyMath.totalNodes >= 2, true)

    const crossSearch = env.graph.overview({ query: '依赖数组' })
    assert.ok(crossSearch.nodes.some((n) => n.name === '依赖数组'))
    const filteredSearch = env.graph.overview({ query: '依赖数组', subject: '线性代数' })
    assert.equal(filteredSearch.nodes.length, 0, '跨学科搜索时不能把其它学科的概念混进来')
  } finally { cleanup(env) }
})

test('页面包含独立知识图谱入口、搜索、关系详情与来源跳转逻辑', () => {
  const html = readFileSync(join(root, 'public', 'index.html'), 'utf8')
  const app = readFileSync(join(root, 'public', 'app.js'), 'utf8')
  const css = readFileSync(join(root, 'public', 'style.css'), 'utf8')
  for (const id of ['graphBadge', 'graphBuild', 'graphSearchForm', 'graphSearchInput', 'graphVisual', 'graphList', 'graphDetail', 'graphMerges', 'graphEmpty', 'graphSubjectTabs', 'graphSubjectOverview']) {
    assert.match(html, new RegExp(`id="${id}"`))
  }
  assert.match(html, /class="panel graph-panel"/)
  assert.match(app, /renderGraphSvg/)
  assert.match(app, /renderGraphSubjectOverview/)
  assert.match(app, /graphSubjectTab/)
  assert.match(app, /selectGraphConcept/)
  assert.match(app, /ignoreGraphItem/)
  assert.match(app, /openAskSource\(\{ videoId: source\.videoId/)
  assert.match(app, /\/api\/graph\/build/)
  assert.match(app, /\/api\/graph\/overview/)
  assert.match(css, /\.graph-panel/)
  assert.match(css, /\.graph-edge\.is-inferred/)
  assert.match(css, /\.graph-origin\.is-inferred/)
  assert.match(css, /\.graph-subject-card/)
})
