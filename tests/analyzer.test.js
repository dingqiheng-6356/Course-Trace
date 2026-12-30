import test from 'node:test'
import assert from 'node:assert/strict'
import { LlmAnalyzer, parseJsonLoose } from '../lib/analyzer.js'
import { buildEvidence, coverageReport, validateNote } from '../lib/evidence.js'
import { resolveConfig } from '../lib/config.js'

test('宽松 JSON 解析能处理代码围栏和常见尾逗号', () => {
  assert.deepEqual(parseJsonLoose('说明\n```json\n{"a":1,"b":[2,],}\n```'), { a: 1, b: [2] })
  assert.equal(parseJsonLoose('不是 JSON'), null)
})

test('没有字幕时仍生成只引用简介的初步地图，并明确覆盖缺口', async () => {
  const snapshot = {
    bvid: 'BVX', cid: '1', page: 1, title: '神经网络入门', desc: '本视频从四则运算出发，介绍单层感知机、向量和多层感知机，并说明权重和激活函数。',
    tags: ['神经网络'], owner: '老师', durationSec: 300, subtitles: [], danmaku: [{ text: '线代又来了', timeMs: 1000 }], comments: [{ text: '适合新手吗', likes: 2 }],
    availability: { transcript: false, danmaku: true, comments: true, transcriptCount: 0, danmakuCount: 1, commentsCount: 1 },
  }
  const evidence = buildEvidence(snapshot)
  const coverage = coverageReport(snapshot, evidence)
  const analyzer = new LlmAnalyzer({}, resolveConfig({ dataDir: 'data', libraryDir: '课程库' }))
  let seenPrompt = ''
  analyzer.complete = async ({ prompt }) => {
    seenPrompt = prompt
    const m = evidence.find((e) => e.kind === 'description').id
    return JSON.stringify({
      summary: '本课简介给出神经网络知识的范围。',
      takeaways: ['从四则运算出发介绍神经网络'],
      keywords: ['神经网络'],
      sections: [{ title: '简介给出的范围', points: [{ text: '视频从四则运算出发，介绍单层感知机、向量和多层感知机。', evidenceIds: [m] }], extensions: [{ title: '联系学习路径', text: '结合简介里的多层感知机，可以把它看作从单层感知机继续扩展的学习路径。', advantages: ['把多个感知机组合起来能表达更复杂的关系。'], howTo: ['先理解单层感知机的加权求和，再叠加多个感知机。'], example: '', evidenceIds: [m] }] }],
      pitfalls: [], audienceInsights: [{ text: '观众联想到线性代数。', evidenceIds: [evidence.find((e) => e.kind === 'danmaku').id] }],
      reviewQuestions: [{ question: '简介说从什么出发？', answer: '从四则运算出发。' }],
    })
  }
  const note = await analyzer.makeNote({
    video: { title: snapshot.title }, tags: snapshot.tags, evidence, snapshot,
    classification: { subjectLabel: '机器学习' }, coverage,
  })
  assert.match(seenPrompt, /初步知识地图/)
  assert.match(seenPrompt, /不得推断具体推导/)
  assert.equal(note.sections.length, 1)
  assert.deepEqual(note.sections[0].points[0].evidenceIds, ['M1'])
  assert.equal(coverage.transcriptAvailable, false)
  assert.match(coverage.note, /未取得/)
  assert.equal(validateNote({ summary: 'x', takeaways: [], sections: [], reviewQuestions: [] }, evidence).sections.length, 0)
})

test('实时草稿按段流式输出，提示终版修订并带出与视频结合的拓展', async () => {
  const snapshot = {
    desc: '用实际代码解释 Hook 为什么能复用状态逻辑。',
    subtitles: [{ fromMs: 12000, toMs: 18000, text: 'Hook 让函数组件复用状态逻辑。' }],
    danmaku: [], comments: [], availability: { transcript: true, danmaku: true, comments: true },
  }
  const evidence = buildEvidence(snapshot)
  const analyzer = new LlmAnalyzer({}, resolveConfig({ dataDir: 'data', libraryDir: '课程库', transcriptChunkChars: 8000, maxTranscriptChunks: 8 }))
  let seenPrompt = ''
  analyzer.complete = async ({ prompt, onDelta }) => {
    seenPrompt = prompt
    const pieces = ['主题：Hook 与状态复用\n视频要点：\n- Hook 复用状态逻辑。（00:12）', '\n拓展讲解（非讲师原话）：\n把 Hook 想成“把状态装进组件的小盒子”：结合 Hook 的状态复用，它让状态和读写逻辑待在一起；也更容易像处理普通函数那样做测试。']
    for (const piece of pieces) onDelta?.(piece)
    return pieces.join('')
  }
  const events = []
  const draftText = await analyzer.streamDrafts({ video: { id: 'BVX:1', title: 'React Hooks 实战' }, evidence, onLive: (event) => events.push(event) })
  const deltas = events.filter((event) => event.type === 'delta').map((event) => event.delta).join('')
  assert.match(seenPrompt, /只总结本段已经出现的内容/)
  assert.match(seenPrompt, /修正：/)
  assert.match(seenPrompt, /拓展讲解（非讲师原话）/)
  assert.match(seenPrompt, /自由选择展开方式/)
  assert.match(seenPrompt, /不必固定栏目/)
  assert.match(deltas, /Hook 与状态复用/)
  assert.match(deltas, /结合 Hook 的状态复用/)
  assert.equal(events.find((event) => event.type === 'part-start').index, 0)
  assert.equal(events.find((event) => event.type === 'part-start').startMs, 12000)
  assert.equal(events.find((event) => event.type === 'part-done').index, 0)
  assert.match(draftText, /【实时草稿 1】/)
  assert.match(draftText, /结合 Hook 的状态复用/)
  // 终版提示词必须明确要求对照完整证据修订草稿，而不能把草稿当证据照抄。
  let finalPrompt = ''
  analyzer.complete = async ({ prompt }) => {
    finalPrompt = prompt
    return JSON.stringify({
      summary: '解释 Hook 的状态复用，并把它与组件生命周期联系起来。',
      takeaways: ['Hook 能复用状态逻辑。'],
      sections: [{ title: 'Hook 与状态复用', points: [{ text: 'Hook 让函数组件复用状态逻辑。', evidenceIds: ['T1'] }], extensions: [{ title: '把状态装进组件自己的小盒子', body: '结合 Hook 的状态复用，可以把它想成把状态装进组件自己的小盒子。\n\n### 为什么更容易复用\n- 状态和读写它的逻辑待在同一个函数里。\n- 每个组件各自调用时，会持有自己的一份状态。', evidenceIds: ['T1'] }] }],
    })
  }
  const final = await analyzer.makeNote({
    video: { title: snapshot.title || 'React Hooks 实战' }, tags: [], evidence, snapshot,
    classification: { subjectLabel: '前端开发' }, coverage: coverageReport(snapshot, evidence), draftText,
  })
  assert.match(finalPrompt, /只是待校正的初稿，不是证据/)
  assert.match(finalPrompt, /严格修订/)
  assert.equal(final.sections[0].extensions.length, 1)
  assert.match(final.sections[0].extensions[0].body, /为什么更容易复用/)
  assert.equal(final.sections[0].extensions[0].advantages, undefined)
})

test('较长讲解的分段抽取留有足够输出空间，避免 JSON 被截断', async () => {
  const analyzer = new LlmAnalyzer({}, resolveConfig({ dataDir: 'data', libraryDir: '课程库' }))
  let maxTokens = 0
  analyzer.complete = async ({ maxTokens: budget }) => {
    maxTokens = budget
    return '{"topics":[]}'
  }
  await analyzer.extractChunks([[{ id: 'T1', kind: 'transcript', text: '这一段讲行列式的定义。', timeMs: 1000 }]])
  assert.equal(maxTokens, 4096)
})
