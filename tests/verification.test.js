import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { ClaimVerifier, extractClaims, splitAtomicClaims } from '../lib/verifier.js'
import { buildEvidence, coverageReport, validateNote } from '../lib/evidence.js'
import { buildVideoView, findPython, renderDocx } from '../lib/document.js'
import { verificationView, pointVerificationFlag } from '../public/verification-view.js'
import { RuntimeSettings } from '../lib/runtime-settings.js'
import { TraceStore } from '../lib/db.js'
import { CourseTraceDaemon } from '../lib/daemon.js'
import { FakeBili, makeService, tempRoot, removeTemp, readDocxText, root, scriptPath } from './helpers.js'

const python = findPython()

function makeEvidence() {
  return buildEvidence({
    desc: '本课讲解 React Hooks 的状态复用与依赖数组。',
    subtitles: [
      { fromMs: 0, toMs: 5000, text: 'Hook 让函数组件可以复用状态逻辑。' },
      { fromMs: 60000, toMs: 65000, text: '依赖数组决定 effect 何时重新执行。' },
    ],
    frames: [{ timeMs: 20000, toMs: 30000, text: 'useEffect(() => {}, [count])' }],
    danmaku: [{ text: '这里讲得清楚', timeMs: 3000 }],
    comments: [{ text: '适合新手吗', likes: 2 }],
    availability: { danmaku: true, comments: true },
  })
}

function claimsFromPrompt(prompt) {
  const marker = '待核验 claims：\n'
  const start = prompt.indexOf(marker) + marker.length
  const end = prompt.indexOf('\n\n只返回', start)
  return JSON.parse(prompt.slice(start, end))
}

function failedFromPrompt(prompt) {
  const marker = '失败 claims：\n'
  const start = prompt.indexOf(marker) + marker.length
  const end = prompt.indexOf('\n\n只返回', start)
  return JSON.parse(prompt.slice(start, end))
}

function scriptedAnalyzer(verifyFn, repairFn) {
  const state = { calls: [], prompts: [] }
  return {
    state,
    async complete({ prompt }) {
      state.calls.push(prompt)
      state.prompts.push(prompt)
      if (prompt.includes('失败 claims：')) return JSON.stringify({ repairs: await repairFn(failedFromPrompt(prompt), state) })
      return JSON.stringify({ results: await verifyFn(claimsFromPrompt(prompt), state) })
    },
  }
}

const QUOTE_T1 = 'Hook 让函数组件可以复用状态逻辑'
const QUOTE_T2 = '依赖数组决定 effect 何时重新执行'
const QUOTE_D1 = '这里讲得清楚'

test('Claim 拆分：长句拆成原子结论，覆盖要点、速览、易错点、观众与复习答案，拓展整体核验', () => {
  const note = {
    summary: 'Hook 让组件复用状态。依赖数组控制执行时机。',
    takeaways: ['要点一。要点二。'],
    sections: [{
      title: 'Hooks',
      points: [{ text: '第一句结论。第二句结论。', evidenceIds: ['T1'] }],
      extensions: [{ title: '类比', body: '这是较长的拓展正文。它有两句话。', evidenceIds: ['T1'] }],
    }],
    pitfalls: [{ text: '易错一。易错二。', evidenceIds: ['T2'] }],
    audienceInsights: [{ text: '观众觉得清楚。', evidenceIds: ['D1'] }],
    reviewQuestions: [{ question: '问题？', answer: '答案一。答案二。' }],
  }
  assert.deepEqual(splitAtomicClaims('第一句。第二句！'), ['第一句。', '第二句！'])
  const claims = extractClaims(note)
  const count = (kind) => claims.filter((c) => c.kind === kind).length
  assert.equal(count('summary'), 2)
  assert.equal(count('takeaway'), 2)
  assert.equal(count('point'), 2, '长要点应拆成多个可核验 claim')
  assert.equal(count('extension'), 1, '拓展按整体概念核验，不拆成逐句事实')
  assert.equal(count('pitfall'), 2)
  assert.equal(count('audience'), 1)
  assert.equal(count('review-answer'), 2)
  assert.ok(claims.find((c) => c.kind === 'extension').text.includes('这是较长的拓展正文'))
  assert.ok(claims.find((c) => c.kind === 'review-answer').context.includes('问题？'))
})

test('逐条核验识别支持、过度推断、无证据与矛盾，并自动修复后再次核验', async () => {
  const evidence = makeEvidence()
  const note = {
    summary: 'Hook 让组件复用状态。依赖数组控制执行时机。',
    takeaways: ['Hook 可以复用状态逻辑。'],
    sections: [{
      title: 'Hooks',
      points: [
        { text: 'Hook 让函数组件可以复用状态逻辑。', evidenceIds: ['T1'] },
        { text: 'Hook 让函数组件在任何地方复用状态并且永不重新渲染。', evidenceIds: ['T1'] },
        { text: '依赖数组可以自动优化所有性能问题。', evidenceIds: ['T2'] },
        { text: '依赖数组决定 effect 在组件挂载前执行。', evidenceIds: ['T2'] },
      ],
      extensions: [{
        title: '生活类比',
        body: '结合视频里 Hook 复用状态逻辑，可以把它想成把常用工具放进自己的工具箱；这是通用的学习类比，并未声称讲师原话。',
        evidenceIds: ['T1'],
      }],
    }],
    pitfalls: [{ text: '不要脱离依赖数组讨论 effect。', evidenceIds: ['T2'] }],
    audienceInsights: [{ text: '观众认为这段讲解清楚。', evidenceIds: ['D1'] }],
    reviewQuestions: [{ question: '依赖数组控制什么？', answer: '依赖数组决定 effect 何时重新执行。' }],
  }
  const analyzer = scriptedAnalyzer((claims) => claims.map((claim) => {
    if (claim.text.includes('挂载前')) return { id: claim.id, status: 'contradicted', evidenceIds: ['T2'], quotes: [{ evidenceId: 'T2', quote: QUOTE_T2 }], reason: '与依赖数组的实际作用矛盾' }
    if (claim.text.includes('自动优化') || claim.text.includes('提升所有性能')) {
      return { id: claim.id, status: 'unsupported', evidenceIds: [], quotes: [], reason: '证据没有提到性能优化' }
    }
    if (claim.text.includes('永不重新渲染')) {
      return { id: claim.id, status: 'partial', evidenceIds: ['T1'], quotes: [{ evidenceId: 'T1', quote: QUOTE_T1 }], reason: '夹带了证据没有的绝对化表述' }
    }
    if (claim.kind === 'audience') return { id: claim.id, status: 'supported', evidenceIds: ['D1'], quotes: [{ evidenceId: 'D1', quote: QUOTE_D1 }], reason: '观众观点有弹幕依据' }
    if (claim.kind === 'extension') return { id: claim.id, status: 'supported', evidenceIds: ['T1'], quotes: [{ evidenceId: 'T1', quote: QUOTE_T1 }], reason: '视频概念真实存在，通识补充不矛盾' }
    if (claim.text.includes('依赖数组') || claim.text.includes('effect')) {
      return { id: claim.id, status: 'supported', evidenceIds: ['T2'], quotes: [{ evidenceId: 'T2', quote: QUOTE_T2 }], reason: '讲解直接支持' }
    }
    return { id: claim.id, status: 'supported', evidenceIds: ['T1'], quotes: [{ evidenceId: 'T1', quote: QUOTE_T1 }], reason: '讲解直接支持' }
  }), (failed) => failed.map((claim) => {
    if (claim.text.includes('永不重新渲染')) return { id: claim.id, action: 'rewrite', text: 'Hook 让函数组件可以复用状态逻辑。', evidenceIds: ['T1'], reason: '收窄到讲解明确说到的范围' }
    if (claim.text.includes('自动优化')) return { id: claim.id, action: 'rewrite', text: '依赖数组可以提升所有性能。', evidenceIds: ['T2'], reason: '尝试改写但仍缺少依据' }
    if (claim.text.includes('挂载前')) return { id: claim.id, action: 'remove', reason: '与证据矛盾，无法保留' }
    return { id: claim.id, action: 'remove', reason: '无法由证据支持' }
  }))
  const verifier = new ClaimVerifier({ analyzer })
  const { note: verified, verification } = await verifier.verifyNote({ note, evidence })
  const byText = (text) => verification.claims.find((c) => c.originalText.includes(text))
  const supported = byText('在任何地方复用状态')
  assert.equal(supported.status, 'supported')
  assert.equal(supported.repair, 'revised')
  assert.equal(supported.evidenceIds.includes('T1'), true)
  assert.ok(supported.finalText.includes('复用状态逻辑'))
  assert.equal(supported.quotes[0].quote, QUOTE_T1)
  const unsupported = byText('自动优化')
  assert.equal(unsupported.status, 'unsupported')
  assert.equal(unsupported.repair, 'failed')
  assert.equal(unsupported.removed, false)
  assert.match(unsupported.reason, /证据没有提到性能优化/)
  const contradicted = byText('挂载前')
  assert.equal(contradicted.status, 'contradicted')
  assert.equal(contradicted.repair, 'removed')
  assert.equal(contradicted.removed, true)
  assert.equal(contradicted.evidenceIds.length, 0)
  const extensionClaim = verification.claims.find((c) => c.kind === 'extension')
  assert.equal(extensionClaim.status, 'supported', '合法的通识拓展应被保留')
  assert.equal(byText('观众认为').status, 'supported', '观众观点可以使用弹幕证据')
  assert.equal(verification.status, 'needs_review')
  assert.equal(verification.summary.total, 11)
  assert.equal(verification.summary.revised, 1)
  assert.equal(verification.summary.removed, 1)
  assert.equal(verification.summary.unsupported, 1)
  assert.equal(verification.summary.contradicted, 1)
  assert.match(verification.message, /部分结论证据不足/)
  // 修复后的文本必须再次进入核验调用，而不是只改文本。
  assert.equal(analyzer.state.calls.length, 5)
  assert.ok(analyzer.state.prompts.some((p) => p.includes('失败 claims：') && p.includes(supported.id)))
  assert.ok(analyzer.state.prompts.some((p) => p.includes('待核验 claims：') && p.includes('复用状态逻辑') && p.includes(supported.id)))
  assert.ok(analyzer.state.prompts.some((p) => p.includes('kind=extension') && p.includes('允许补充正确的通识')), '拓展讲解应保留通识补充空间，而不是按讲师原话硬审')
  const points = verified.sections[0].points
  assert.equal(points.length, 3, '矛盾且被移除的要点不应留在终版')
  assert.equal(points[1].text, 'Hook 让函数组件可以复用状态逻辑。')
  assert.equal(points[1].verification.status, 'supported')
  assert.equal(points[1].verification.repair, 'revised')
  assert.equal(points[2].text, '依赖数组可以自动优化所有性能问题。')
  assert.equal(points[2].verification.status, 'unsupported')
  assert.equal(points[2].verification.repair, 'failed')
  assert.match(points[2].verification.reason, /性能优化/)
  assert.equal(verified.sections[0].extensions.length, 1)
  assert.equal(verified.sections[0].extensions[0].verification.status, 'supported')
  assert.match(verified.sections[0].extensions[0].body, /工具箱/)
})

test('虚假 evidenceId、伪造引文与观众证据冒充课程事实都会被拒绝', async () => {
  const evidence = makeEvidence()
  const note = {
    summary: '', takeaways: [],
    sections: [{
      title: 'Hooks',
      points: [
        { text: '依赖数组决定 effect 何时重新执行。', evidenceIds: ['T2'] },
        { text: 'Hook 让函数组件可以复用状态逻辑。', evidenceIds: ['T1'] },
        { text: 'Hook 只能在类组件中使用。', evidenceIds: ['T1'] },
      ],
      extensions: [],
    }],
    pitfalls: [], audienceInsights: [{ text: '观众认为这段讲解清楚。', evidenceIds: ['D1'] }], reviewQuestions: [],
  }
  let repairedP2 = false
  const analyzer = scriptedAnalyzer((claims) => claims.map((claim) => {
    if (claim.text.includes('依赖数组决定')) {
      return { id: claim.id, status: 'supported', evidenceIds: ['T999'], quotes: [{ evidenceId: 'T999', quote: '不存在的证据' }], reason: '引用不存在的编号' }
    }
    if (claim.text.includes('只能在类组件')) {
      return { id: claim.id, status: 'supported', evidenceIds: ['D1'], quotes: [{ evidenceId: 'D1', quote: QUOTE_D1 }], reason: '拿弹幕证明课程事实' }
    }
    if (claim.text.includes('复用状态逻辑')) {
      if (!repairedP2) return { id: claim.id, status: 'supported', evidenceIds: ['T1'], quotes: [{ evidenceId: 'T1', quote: '这段引文在证据里根本不存在' }], reason: '引文可能是编的' }
      return { id: claim.id, status: 'supported', evidenceIds: ['T1'], quotes: [{ evidenceId: 'T1', quote: QUOTE_T1 }], reason: '复查通过' }
    }
    if (claim.kind === 'audience') {
      return { id: claim.id, status: 'supported', evidenceIds: ['D1'], quotes: [{ evidenceId: 'D1', quote: QUOTE_D1 }], reason: '观众观点有弹幕依据' }
    }
    return { id: claim.id, status: 'unsupported', evidenceIds: [], quotes: [], reason: '无依据' }
  }), (failed) => failed.map((claim) => {
    if (claim.text.includes('复用状态逻辑')) {
      repairedP2 = true
      return { id: claim.id, action: 'rewrite', text: 'Hook 让函数组件可以复用状态逻辑。', evidenceIds: ['T1'], reason: '去掉编造引文' }
    }
    return { id: claim.id, action: 'remove', reason: '无法由有效证据支持' }
  }))
  const verifier = new ClaimVerifier({ analyzer })
  const { note: verified, verification } = await verifier.verifyNote({ note, evidence })
  const fakeId = verification.claims.find((c) => c.originalText.includes('依赖数组决定'))
  assert.equal(fakeId.status, 'unsupported')
  assert.equal(fakeId.removed, true)
  assert.deepEqual(fakeId.evidenceIds, [])
  assert.ok(fakeId.rejectedEvidenceIds.includes('T999'))
  assert.ok(!verified.sections[0].points.some((p) => p.text.includes('依赖数组决定')))
  const fakeQuote = verification.claims.find((c) => c.originalText.includes('复用状态逻辑'))
  assert.equal(fakeQuote.initialStatus, 'unsupported')
  assert.equal(fakeQuote.status, 'supported')
  assert.equal(fakeQuote.repair, 'revised')
  assert.equal(fakeQuote.quotes.length, 1)
  assert.equal(fakeQuote.quotes[0].quote, QUOTE_T1)
  assert.ok(!fakeQuote.quotes.some((q) => q.quote.includes('根本不存在')))
  const audienceAsFact = verification.claims.find((c) => c.originalText.includes('只能在类组件'))
  assert.equal(audienceAsFact.status, 'unsupported')
  assert.equal(audienceAsFact.removed, true)
  assert.deepEqual(audienceAsFact.evidenceIds, [])
  assert.ok(audienceAsFact.rejectedEvidenceIds.includes('D1'), '课程事实不能拿弹幕/评论当证据')
  const audienceClaim = verification.claims.find((c) => c.kind === 'audience')
  assert.equal(audienceClaim.status, 'supported')
  assert.deepEqual(audienceClaim.evidenceIds, ['D1'])
  assert.equal(verified.sections[0].points.length, 1)
  assert.equal(verified.sections[0].points[0].verification.status, 'supported')
  assert.equal(verification.status, 'revised')
})

test('verifier 返回坏 JSON 或超时时标记失败/未核验，不会把 claim 当成全部通过', async () => {
  const evidence = makeEvidence()
  const note = { summary: '', takeaways: [], sections: [{ title: 'Hooks', points: [{ text: 'Hook 让函数组件可以复用状态逻辑。', evidenceIds: ['T1'] }], extensions: [] }], pitfalls: [], audienceInsights: [], reviewQuestions: [] }
  const bad = { complete: async () => '这不是 JSON', calls: 0 }
  const badOriginal = bad.complete
  bad.complete = async (...args) => { bad.calls += 1; return badOriginal(...args) }
  const badVerifier = new ClaimVerifier({ analyzer: bad, timeoutMs: 500 })
  const badResult = await badVerifier.verifyNote({ note, evidence })
  assert.equal(badResult.verification.status, 'failed')
  assert.equal(badResult.verification.summary.unverified, 1)
  assert.equal(badResult.verification.summary.supported, 0)
  assert.equal(badResult.verification.claims[0].status, 'unverified')
  assert.equal(badResult.verification.claims[0].repair, 'unverified')
  assert.equal(badResult.note.sections[0].points[0].verification.status, 'unverified')
  assert.match(badResult.verification.message, /未完成/)
  assert.equal(bad.calls, 2, '坏 JSON 应有重试而不是直接当成通过')

  const slow = { calls: 0, complete: async () => { slow.calls += 1; return new Promise(() => {}) } }
  const slowVerifier = new ClaimVerifier({ analyzer: slow, timeoutMs: 20 })
  const started = Date.now()
  const slowResult = await slowVerifier.verifyNote({ note, evidence })
  assert.ok(Date.now() - started < 2000)
  assert.equal(slowResult.verification.status, 'failed')
  assert.equal(slowResult.verification.claims[0].status, 'unverified')
  assert.equal(slow.calls, 2, '超时后也应重试一次再标记失败')

  const repairJunk = { calls: 0, async complete({ prompt }) {
    repairJunk.calls += 1
    if (prompt.includes('失败 claims：')) return 'not json'
    return JSON.stringify({ results: claimsFromPrompt(prompt).map((c) => ({ id: c.id, status: 'unsupported', evidenceIds: [], quotes: [], reason: '证据不足' })) })
  } }
  const repairVerifier = new ClaimVerifier({ analyzer: repairJunk })
  const repairResult = await repairVerifier.verifyNote({ note, evidence })
  assert.equal(repairResult.verification.status, 'needs_review')
  assert.equal(repairResult.verification.summary.supported, 0)
  assert.equal(repairResult.verification.claims[0].status, 'unsupported')
  assert.equal(repairResult.verification.claims[0].repair, 'failed')
  assert.equal(repairResult.verification.claims[0].removed, false)
  assert.equal(repairJunk.calls, 3, '修订坏 JSON 重试后失败，原 claim 被标记未通过而不是静默通过')
})

test('自动修复后的新文本必须再次核验：再次核验不通过就不采用改写', async () => {
  const evidence = makeEvidence()
  const original = 'Hook 让函数组件在任何地方复用状态并且永不重新渲染。'
  const revised = 'Hook 让函数组件可以复用状态逻辑。'
  const makeNote = () => ({ summary: '', takeaways: [], sections: [{ title: 'Hooks', points: [{ text: original, evidenceIds: ['T1'] }], extensions: [] }], pitfalls: [], audienceInsights: [], reviewQuestions: [] })
  const run = async (recheckStatus) => {
    let calls = 0
    const analyzer = { async complete({ prompt }) {
      calls += 1
      if (prompt.includes('失败 claims：')) {
        const failed = failedFromPrompt(prompt)
        return JSON.stringify({ repairs: failed.map((c) => ({ id: c.id, action: 'rewrite', text: revised, evidenceIds: ['T1'], reason: '收窄表述' })) })
      }
      const claims = claimsFromPrompt(prompt)
      const id = claims[0].id
      if (calls === 1) return JSON.stringify({ results: [{ id, status: 'partial', evidenceIds: ['T1'], quotes: [{ evidenceId: 'T1', quote: QUOTE_T1 }], reason: '绝对化表述' }] })
      if (calls === 3) return JSON.stringify({ results: [{ id, status: recheckStatus, evidenceIds: recheckStatus === 'supported' ? ['T1'] : [], quotes: recheckStatus === 'supported' ? [{ evidenceId: 'T1', quote: QUOTE_T1 }] : [], reason: recheckStatus === 'supported' ? '复查通过' : '改写后仍缺少依据' }] })
      return JSON.stringify({ results: claims.map((c) => ({ id: c.id, status: 'supported', evidenceIds: ['T1'], quotes: [{ evidenceId: 'T1', quote: QUOTE_T1 }], reason: 'ok' })) })
    } }
    const verifier = new ClaimVerifier({ analyzer })
    const result = await verifier.verifyNote({ note: makeNote(), evidence })
    return { ...result, calls }
  }
  const fail = await run('unsupported')
  assert.equal(fail.calls, 3)
  assert.equal(fail.verification.claims[0].repair, 'failed')
  assert.equal(fail.verification.claims[0].status, 'partial')
  assert.equal(fail.note.sections[0].points[0].text, original, '再次核验失败时不能采用未通过的改写')
  assert.notEqual(fail.verification.status, 'verified')
  const ok = await run('supported')
  assert.equal(ok.calls, 3)
  assert.equal(ok.verification.claims[0].repair, 'revised')
  assert.equal(ok.verification.claims[0].status, 'supported')
  assert.equal(ok.note.sections[0].points[0].text, revised)
  assert.equal(ok.note.sections[0].points[0].verification.repair, 'revised')
  assert.equal(ok.verification.status, 'revised')
})

test('服务生成终版时保存核验结果并写入 Word；旧笔记无核验数据仍正常打开并显示尚未核验', async (t) => {
  const evidence = makeEvidence()
  const note = {
    summary: 'Hook 让组件复用状态逻辑。', takeaways: ['Hook 可以复用状态逻辑。'], keywords: ['Hooks'],
    sections: [{
      title: 'Hooks',
      points: [
        { text: 'Hook 让函数组件可以复用状态逻辑。', evidenceIds: ['T1'] },
        { text: 'Hook 让组件在任何地方复用状态并且永不重新渲染。', evidenceIds: ['T1'] },
      ],
      extensions: [{ title: '生活类比', body: '结合视频中 Hook 复用状态逻辑，可以把它想成把常用工具放进自己的工具箱。', evidenceIds: ['T1'] }],
    }],
    pitfalls: [], audienceInsights: [], reviewQuestions: [{ question: 'Hook 能做什么？', answer: 'Hook 让函数组件复用状态逻辑。' }],
  }
  const analyzer = {
    async classify() { return { isCourse: true, subjectMode: 'new', subjectId: '', newSubjectName: '前端开发', keywords: ['React Hooks'], reason: 'React 教程' } },
    async analyze({ coverage }) { return { note: structuredClone(note), coverage } },
    async complete({ prompt }) {
      if (prompt.includes('失败 claims：')) {
        const failed = failedFromPrompt(prompt)
        return JSON.stringify({ repairs: failed.map((c) => ({ id: c.id, action: 'rewrite', text: 'Hook 让函数组件可以复用状态逻辑。', evidenceIds: ['T1'], reason: '收窄表述' })) })
      }
      const claims = claimsFromPrompt(prompt)
      return JSON.stringify({ results: claims.map((c) => {
        if (c.text.includes('永不重新渲染')) return { id: c.id, status: 'partial', evidenceIds: ['T1'], quotes: [{ evidenceId: 'T1', quote: 'Hook 让我们在函数组件中复用状态逻辑' }], reason: '绝对化表述' }
        if (c.kind === 'audience') return { id: c.id, status: 'supported', evidenceIds: ['D1'], quotes: [{ evidenceId: 'D1', quote: QUOTE_D1 }], reason: '有依据' }
        return { id: c.id, status: 'supported', evidenceIds: ['T1'], quotes: [{ evidenceId: 'T1', quote: 'Hook 让我们在函数组件中复用状态逻辑' }], reason: '讲解支持' }
      }) })
    },
  }
  const env = await makeService({ analyzer })
  t.after(() => { env.service.stop(); env.store.close(); removeTemp(env.base) })
  const accepted = await env.service.acceptSignal({ url: 'https://www.bilibili.com/video/BV1TEST/?p=1' })
  await env.service.tick()
  assert.equal(env.store.getJob(accepted.videoId).state, 'done')
  const row = env.store.getNote(accepted.videoId)
  assert.equal(row.note.verification.status, 'revised')
  assert.equal(row.note.verification.summary.revised, 1)
  assert.equal(row.note.sections[0].points[1].text, 'Hook 让函数组件可以复用状态逻辑。')
  assert.equal(row.note.sections[0].points[1].verification.repair, 'revised')
  const doc = env.store.getDocument(`video:${accepted.videoId}`)
  const text = readDocxText(doc.path)
  assert.match(text, /证据核验：部分结论已修订/)
  assert.match(text, /已修订 1 条/)
  assert.match(text, /模型辅助核验/)
  assert.match(text, /\[已修订\]/)
  assert.doesNotMatch(text, /转写|字幕|OCR/i)

  // 旧笔记没有 verification 数据：Word 显示尚未核验，页面 helper 也显示尚未核验。
  const legacyEvidence = buildEvidence({ desc: '这是足够长的旧视频简介，用于兼容测试。', subtitles: [{ fromMs: 1000, toMs: 5000, text: '旧笔记的讲解内容。' }], danmaku: [], comments: [], availability: { danmaku: true, comments: true } })
  const legacyNote = validateNote({
    summary: '旧笔记摘要内容完整。', takeaways: ['旧要点'],
    sections: [{ title: '旧主题', points: [{ text: '旧笔记的讲解内容。', evidenceIds: ['T1'] }], extensions: [{ title: '旧拓展', body: '结合旧讲解的说明。', evidenceIds: ['T1'] }] }],
    pitfalls: [], audienceInsights: [], reviewQuestions: [],
  }, legacyEvidence)
  assert.equal(legacyNote.verification, undefined)
  const base = tempRoot('verify-legacy')
  t.after(() => removeTemp(base))
  const outPath = join(base, 'legacy.docx')
  renderDocx({
    python, scriptPath, outPath,
    data: buildVideoView({
      video: { id: 'BVOLD:1', bvid: 'BVOLD', cid: '1', page: 1, title: '旧课程', url: 'https://www.bilibili.com/video/BVOLD/', author: '老师', durationMs: 60000, createdAt: Date.now() },
      subject: { name: '旧学科' }, note: legacyNote, evidence: legacyEvidence,
      coverage: { transcriptAvailable: true, transcriptSegments: 1, descriptionAvailable: true, danmakuAvailable: true, commentsAvailable: true, danmakuItems: 0, commentItems: 0, note: '已取得课程讲解内容。' },
    }),
  })
  const legacyText = readDocxText(outPath)
  assert.match(legacyText, /证据核验：尚未核验/)
  assert.doesNotMatch(legacyText, /证据已核验|转写|字幕/)
  assert.equal(verificationView(undefined).label, '尚未核验')
  assert.equal(verificationView(legacyNote.verification).label, '尚未核验')
})

test('页面核验展示 helper 与 Word 待核对标注不暴露内部推理', async (t) => {
  const verified = verificationView({
    status: 'verified', message: '证据已核验：3 条结论均有证据支持。',
    summary: { total: 3, supported: 3, revised: 0, removed: 0, partial: 0, unsupported: 0, unverified: 0 },
    claims: [],
  })
  assert.equal(verified.label, '证据已核验')
  assert.equal(verified.tone, 'ok')
  assert.match(verified.counts, /共 3 条结论/)
  const revised = verificationView({ status: 'revised', summary: { total: 3, revised: 1, removed: 1, supported: 1 } })
  assert.equal(revised.label, '部分结论已修订')
  const review = verificationView({
    status: 'needs_review',
    summary: { total: 2, supported: 1, unsupported: 1 },
    claims: [{ id: 'K2', kind: 'point', location: '主题 1 · 要点 2', status: 'unsupported', repair: 'failed', reason: '证据没有提到性能优化', finalText: '这条结论没有依据。', quotes: [] }],
  })
  assert.equal(review.label, '部分结论待核对')
  assert.equal(review.tone, 'warn')
  assert.equal(review.flagged.length, 1)
  assert.equal(review.flagged[0].statusLabel, '证据不足')
  assert.match(review.flagged[0].reason, /性能优化/)
  const failed = verificationView({ status: 'failed', summary: { total: 1, unverified: 1 } })
  assert.equal(failed.label, '证据校验未完成')
  assert.equal(failed.tone, 'error')
  assert.equal(pointVerificationFlag({ verification: { status: 'partial', reason: '部分支持' } }).text, '部分支持')
  assert.equal(pointVerificationFlag({ verification: { status: 'unsupported', reason: '证据不足' } }).text, '证据不足')
  assert.equal(pointVerificationFlag({ verification: { status: 'supported', repair: 'revised', reason: '已改写' } }).text, '已修订')
  assert.equal(pointVerificationFlag({}), null)

  const legacyEvidence = buildEvidence({ desc: '这是足够长的旧视频简介，用于兼容测试。', subtitles: [{ fromMs: 1000, toMs: 5000, text: '旧笔记的讲解内容。' }], danmaku: [], comments: [], availability: { danmaku: true, comments: true } })
  const note = {
    summary: '本课讲解 Hook。', takeaways: [], keywords: [],
    verification: {
      version: 1, status: 'needs_review', checkedAt: Date.now(),
      summary: { total: 2, supported: 1, partial: 0, unsupported: 1, contradicted: 0, unverified: 0, revised: 0, removed: 0, groups: { total: 1, failed: 0 }, calls: 1 },
      claims: [
        { id: 'K1', kind: 'point', location: '主题 1 · 要点 1', status: 'supported', initialStatus: 'supported', repair: 'none', removed: false, evidenceIds: ['T1'], quotes: [], reason: '直接支持', originalText: '旧笔记的讲解内容。', finalText: '旧笔记的讲解内容。' },
        { id: 'K2', kind: 'point', location: '主题 1 · 要点 2', status: 'unsupported', initialStatus: 'unsupported', repair: 'failed', removed: false, evidenceIds: [], quotes: [], reason: '证据没有提到高级优化', originalText: '旧笔记提到了高级优化。', finalText: '旧笔记提到了高级优化。' },
      ],
      message: '部分结论证据不足：共 2 条，待核对 1 条。',
    },
    sections: [{
      title: '旧主题',
      points: [
        { text: '旧笔记的讲解内容。', evidenceIds: ['T1'], verification: { status: 'supported', repair: 'none', reason: '', evidenceIds: ['T1'] } },
        { text: '旧笔记提到了高级优化。', evidenceIds: [], verification: { status: 'unsupported', repair: 'failed', reason: '证据没有提到高级优化', evidenceIds: [] } },
      ],
      extensions: [],
    }],
    pitfalls: [], audienceInsights: [], reviewQuestions: [],
  }
  const base = tempRoot('verify-word')
  t.after(() => removeTemp(base))
  const outPath = join(base, 'review.docx')
  renderDocx({
    python, scriptPath, outPath,
    data: buildVideoView({
      video: { id: 'BVNEW:1', bvid: 'BVNEW', cid: '1', page: 1, title: '新课程', url: '', author: '老师', durationMs: 60000, createdAt: Date.now() },
      subject: { name: '前端开发' }, note, evidence: legacyEvidence,
      coverage: { transcriptAvailable: true, transcriptSegments: 1, descriptionAvailable: true, danmakuAvailable: true, commentsAvailable: true, danmakuItems: 0, commentItems: 0, note: '已取得课程讲解内容。' },
    }),
  })
  const text = readDocxText(outPath)
  assert.match(text, /证据核验：部分结论待核对/)
  assert.match(text, /证据不足 1 条/)
  assert.match(text, /待核对结论/)
  assert.match(text, /\[证据不足\]/)
  assert.match(text, /证据没有提到高级优化/)
  assert.doesNotMatch(text, /转写|字幕|OCR/i)
})

test('独立后台 API 返回核验数据，核验开关可切换，旧笔记返回尚未核验', async (t) => {
  const base = tempRoot('verify-daemon')
  const free = await new Promise((resolve) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
  })
  const daemon = new CourseTraceDaemon({ dataDir: join(base, 'data'), libraryDir: join(base, '库'), appPort: free, observationEnabled: false, transcription: 'off' })
  const bili = new FakeBili()
  daemon.bili = bili
  daemon.service.bili = bili
  const analyzer = {
    async classify() { return { isCourse: true, subjectMode: 'new', subjectId: '', newSubjectName: '前端开发', keywords: ['React'], reason: 'React 课程' } },
    async analyze({ coverage, evidence }) {
      const t1 = evidence.find((e) => e.kind === 'transcript')
      return {
        note: {
          summary: '本课讲解 Hook 的状态复用。', takeaways: ['Hook 可以复用状态逻辑。'], keywords: ['Hooks'],
          sections: [{ title: 'Hooks', points: [{ text: 'Hook 让函数组件可以复用状态逻辑。', evidenceIds: [t1.id] }], extensions: [{ title: '小盒子类比', body: '结合视频里的状态复用，可以把 Hook 想成把状态放进组件自己的小盒子。', evidenceIds: [t1.id] }] }],
          pitfalls: [], audienceInsights: [], reviewQuestions: [],
        },
        coverage,
      }
    },
    async complete({ prompt }) {
      const claims = claimsFromPrompt(prompt)
      return JSON.stringify({ results: claims.map((c) => ({ id: c.id, status: 'supported', evidenceIds: [c.kind === 'audience' ? 'D1' : 'T1'], quotes: c.kind === 'audience' ? [] : [{ evidenceId: 'T1', quote: 'Hook 让我们在函数组件中复用状态逻辑' }], reason: '有证据支持' })) })
    },
  }
  daemon.analyzer = analyzer
  daemon.service.analyzer = analyzer
  t.after(async () => { try { await daemon.stop() } catch { /* ignore */ } removeTemp(base) })
  const { url } = await daemon.start()
  const accepted = await daemon.service.acceptSignal({ url: 'https://www.bilibili.com/video/BV1TEST/?p=1' })
  await daemon.service.tick()
  const noteRes = await (await fetch(url + '/api/notes/' + encodeURIComponent(accepted.videoId))).json()
  assert.equal(noteRes.note.verification.status, 'verified')
  assert.equal(noteRes.note.verification.summary.supported > 0, true)
  assert.equal(noteRes.verification.status, 'verified')
  assert.ok(noteRes.note.verification.claims.every((c) => c.status === 'supported'))
  let state = await (await fetch(url + '/api/state')).json()
  assert.equal(state.verification.mode, 'auto')
  assert.equal(state.verification.available, true)
  assert.equal(state.verification.enabled, true)
  assert.equal(state.notes.find((n) => n.videoId === accepted.videoId).verificationStatus, 'verified')

  const headers = { 'Content-Type': 'application/json', 'X-CourseTrace': '1' }
  let res = await fetch(url + '/api/settings', { method: 'PATCH', headers, body: JSON.stringify({ verification: false }) })
  assert.equal(res.status, 200)
  state = await res.json()
  assert.equal(state.verification.enabled, false)
  assert.equal(state.settings.verification, false)
  assert.equal(daemon.service.verificationEnabled, false)
  res = await fetch(url + '/api/settings', { method: 'PATCH', headers, body: JSON.stringify({ verification: true }) })
  state = await res.json()
  assert.equal(state.verification.enabled, true)
  assert.equal(daemon.service.verificationEnabled, true)
  res = await fetch(url + '/api/settings', { method: 'PATCH', headers, body: JSON.stringify({ verification: 'x' }) })
  assert.equal(res.status, 400)

  // 旧笔记没有 verification 字段，API 返回 null，页面 helper 显示尚未核验。
  const subjectId = daemon.store.getNote(accepted.videoId).subjectId
  const oldId = 'BVOLD:1'
  daemon.store.insertVideo({ id: oldId, bvid: 'BVOLD', cid: '1', page: 1, title: '旧课程', status: 'delivered', subjectId, createdAt: Date.now() })
  daemon.store.saveNote({
    videoId: oldId, subjectId,
    note: { summary: '旧笔记摘要，尚未有核验数据。', takeaways: ['旧要点'], sections: [{ title: '旧主题', points: [{ text: '旧笔记要点。', evidenceIds: [] }] }] },
    evidence: [],
  })
  const oldRes = await (await fetch(url + '/api/notes/' + encodeURIComponent(oldId))).json()
  assert.equal(oldRes.note.verification, undefined)
  assert.equal(oldRes.verification, null)
  assert.equal(verificationView(oldRes.note.verification).label, '尚未核验')
  state = await (await fetch(url + '/api/state')).json()
  assert.equal(state.notes.find((n) => n.videoId === oldId).verificationStatus, null)
})

test('运行设置支持 verification 开关并校验类型', (t) => {
  const base = tempRoot('verify-settings')
  t.after(() => removeTemp(base))
  const store = new TraceStore(join(base, 'db.sqlite'))
  try {
    const settings = new RuntimeSettings(store, { pollIntervalMs: 10000, stablePolls: 2, verification: true })
    assert.equal(settings.get().verification, true)
    settings.patch({ verification: false })
    assert.equal(settings.get().verification, false)
    settings.patch({ verification: true })
    assert.equal(settings.get().verification, true)
    assert.throws(() => settings.patch({ verification: 'yes' }), /verification 必须是布尔值/)
    assert.throws(() => settings.patch({ verification: 1 }), /verification 必须是布尔值/)
  } finally { store.close() }
})
