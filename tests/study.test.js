import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { TraceStore } from '../lib/db.js'
import {
  FSRS_VERSION, FSRS_WEIGHTS, CARD_STATES, scheduleCard, initDifficulty, initStability,
  retrievability, nextIntervalDays, normalizeRating,
} from '../lib/fsrs.js'
import { StudyStore, buildLocalCandidates, localDateKey, startOfLocalDay, endOfLocalDay } from '../lib/study.js'
import { KbIndex } from '../lib/kb.js'
import { KnowledgeGraph } from '../lib/graph.js'
import { GraphBuilder } from '../lib/graph-builder.js'
import { CourseTraceDaemon } from '../lib/daemon.js'
import { root, tempRoot, removeTemp } from './helpers.js'

const HEADERS = { 'Content-Type': 'application/json', 'X-CourseTrace': '1' }
const DAY = 86400000
const LOCAL_NOON = (day, month = 0, year = 2027) => new Date(year, month, day, 12, 0, 0).getTime()

function makeEnv() {
  const base = tempRoot('study')
  const store = new TraceStore(join(base, 'data', 'coursetrace.db'))
  const study = new StudyStore(join(base, 'data', 'study.sqlite'))
  return { base, store, study }
}

function cleanup(env) {
  try { env.study?.close() } catch { /* ignore */ }
  try { env.store?.close() } catch { /* ignore */ }
  removeTemp(env.base)
}

function addSubject(store, id, name) {
  if (store.getSubject(id)) return store.getSubject(id)
  return store.insertSubject({ id, name, aliases: [], keywords: [], createdAt: 1, updatedAt: 1 })
}

function seedNote(store, { videoId, bvid = 'BV1', cid = '1', title, part = '', subjectId, subjectName = '前端开发', evidence, note, createdAt = 1000, noteUpdatedAt = 1000, tags = [] }) {
  const subject = store.getSubject(subjectId) || addSubject(store, subjectId, subjectName)
  if (store.getVideo(videoId)) store.updateVideo(videoId, { title, part, subjectId: subject.id, metadata: { tags } })
  else store.insertVideo({ id: videoId, bvid, cid, page: 1, part, title, subjectId: subject.id, url: `https://www.bilibili.com/video/${bvid}/?p=1`, createdAt, metadata: { tags } })
  store.saveNote({ videoId, subjectId: subject.id, note, evidence })
  store.db.prepare('UPDATE notes SET updated_at = ? WHERE video_id = ?').run(noteUpdatedAt, videoId)
}

function verifiedQuestionsNote({ questions, pointText = '依赖数组决定 effect 何时重新执行。', evidenceText = '依赖数组决定 effect 何时重新执行。', title = '依赖数组', keywords = ['依赖数组', 'React Hooks'], verificationStatus = 'verified', claimStatuses = {} }) {
  const claims = questions.map((_, index) => ({
    kind: 'review-answer', itemIndex: index, status: claimStatuses[index] || 'supported', removed: false, evidenceIds: ['T1'],
  }))
  claims.push({ kind: 'point', sectionIndex: 0, pointIndex: 0, status: 'supported', removed: false, evidenceIds: ['T1'] })
  return {
    summary: '本课讲解依赖数组。', takeaways: ['依赖数组控制 effect 执行时机。'], keywords,
    sections: [{ title, points: [{ text: pointText, evidenceIds: ['T1'] }], extensions: [] }],
    pitfalls: [], audienceInsights: [], reviewQuestions: questions,
    verification: { status: verificationStatus, checkedAt: 1000, summary: { total: claims.length }, claims },
  }
}

test('FSRS-5 四档评分更新 difficulty/stability/due/reps/lapses，并保持确定性', () => {
  const now = LOCAL_NOON(10)
  assert.equal(FSRS_VERSION, 'FSRS-5')
  assert.equal(FSRS_WEIGHTS.length, 19)
  assert.equal(normalizeRating('good'), 3)
  assert.equal(normalizeRating(1), 1)
  assert.throws(() => normalizeRating(5), /评分必须是/)

  const again = scheduleCard({}, 1, now)
  const hard = scheduleCard({}, 2, now)
  const good = scheduleCard({}, 3, now)
  const easy = scheduleCard({}, 4, now)
  assert.equal(again.state, CARD_STATES.learning)
  assert.equal(again.due, now + 10 * 60 * 1000)
  assert.equal(again.stability, FSRS_WEIGHTS[0])
  assert.equal(again.reps, 1)
  assert.equal(again.lapses, 0)
  assert.equal(hard.state, CARD_STATES.review)
  assert.equal(good.state, CARD_STATES.review)
  assert.equal(easy.state, CARD_STATES.review)
  assert.ok(again.stability < hard.stability && hard.stability < good.stability && good.stability < easy.stability)
  assert.ok(again.difficulty > hard.difficulty && hard.difficulty > good.difficulty && good.difficulty > easy.difficulty)
  assert.equal(good.due, now + 3 * DAY, 'Good 初始稳定性约 3.17 天，取整为 3 天')
  assert.equal(easy.due, now + 16 * DAY)
  assert.equal(hard.due, now + DAY)
  assert.equal(good.reviewLog.stateBefore, CARD_STATES.new)
  assert.equal(good.reviewLog.stateAfter, CARD_STATES.review)
  assert.equal(good.lastReview, now)
  assert.ok(Math.abs(initDifficulty(3) - FSRS_WEIGHTS[4]) < 1e-6)
  assert.equal(initStability(4), FSRS_WEIGHTS[3])
  assert.ok(Math.abs(retrievability(0, 3.173) - 1) < 1e-9)
  assert.ok(Math.abs(retrievability(3.173, 3.173) - 0.9) < 1e-4)
  assert.equal(nextIntervalDays(3.173), 3)

  const later = now + 3 * DAY
  const remembered = scheduleCard(good, 3, later)
  assert.equal(remembered.state, CARD_STATES.review)
  assert.ok(remembered.stability > good.stability, '成功回忆后稳定性应增加')
  assert.ok(remembered.due > later + 3 * DAY, '间隔应随稳定性变长')
  assert.equal(remembered.reps, 2)
  assert.equal(remembered.lapses, 0)
  assert.equal(remembered.elapsedDays, 3)
  assert.equal(remembered.lastReview, later)

  const hardReview = scheduleCard(good, 2, later)
  const goodReview = scheduleCard(good, 3, later)
  const easyReview = scheduleCard(good, 4, later)
  assert.ok(hardReview.stability < goodReview.stability && goodReview.stability < easyReview.stability)
  assert.ok(hardReview.difficulty > goodReview.difficulty && goodReview.difficulty > easyReview.difficulty)

  const forgotten = scheduleCard(good, 1, later)
  assert.equal(forgotten.state, CARD_STATES.relearning)
  assert.equal(forgotten.lapses, 1)
  assert.equal(forgotten.reps, 2)
  assert.equal(forgotten.due, later + 10 * 60 * 1000)
  assert.ok(forgotten.difficulty > good.difficulty)
  assert.ok(forgotten.stability < good.stability)
  const againInRelearning = scheduleCard(forgotten, 1, later + 11 * 60 * 1000)
  assert.equal(againInRelearning.state, CARD_STATES.relearning)
  assert.equal(againInRelearning.lapses, 1, '重学阶段再次按重来不重复累计遗忘次数，只在复习卡遗忘时累计')
  assert.equal(againInRelearning.reps, 3)
  const relearned = scheduleCard(againInRelearning, 3, later + 12 * 60 * 1000)
  assert.equal(relearned.state, CARD_STATES.review)
  assert.ok(relearned.scheduledDays >= 1)
  assert.ok(relearned.due > later + 12 * 60 * 1000)
  assert.equal(relearned.lapses, 1)

  assert.deepEqual(scheduleCard(good, 4, later), easyReview, '相同输入必须得到相同调度结果')
})

test('固定 now 下新卡、到期、逾期与每日上限行为确定，显示答案不推进', () => {
  const env = makeEnv()
  try {
    const now = LOCAL_NOON(10)
    seedNote(env.store, {
      videoId: 'BV1:1', subjectId: 'sub_front', title: 'React Hooks 实战', noteUpdatedAt: now,
      evidence: [{ id: 'T1', kind: 'transcript', text: '依赖数组决定 effect 何时重新执行。', timeMs: 60000 }],
      note: verifiedQuestionsNote({
        questions: [
          { question: '依赖数组的作用是什么？', answer: '依赖数组决定 effect 何时重新执行。' },
          { question: '为什么需要依赖数组？', answer: '让 effect 在依赖变化时重新执行。' },
          { question: 'effect 依赖项变化会发生什么？', answer: '依赖数组变化会触发 effect 重新执行。' },
          { question: '怎样避免 effect 重复执行？', answer: '正确填写依赖数组以控制执行时机。' },
          { question: '依赖数组为空表示什么？', answer: '空依赖数组表示只在挂载后执行一次。' },
        ],
      }),
    })
    const generated = env.study.generateLocal(env.store, { now })
    assert.equal(generated.created, 5)
    assert.equal(generated.totalCards, 5)
    assert.deepEqual(env.study.setSettings({ newPerDay: 2, reviewsPerDay: 2 }), { newPerDay: 2, reviewsPerDay: 2 })
    assert.throws(() => env.study.setSettings({ newPerDay: -1 }), /0 到 500/)
    assert.throws(() => env.study.setSettings({ unknown: 1 }), /未知复习设置项/)
    assert.throws(() => env.study.setSettings({ reviewsPerDay: 501 }), /0 到 500/)

    let status = env.study.status(env.store, now)
    assert.equal(status.newEligible, 5)
    assert.equal(status.newAvailable, 2)
    assert.equal(status.newRemainingToday, 2)
    assert.equal(status.dueCount, 0)
    assert.equal(status.queueCount, 2)
    assert.equal(status.totalReviews, 0)
    const q1 = env.study.dueQueue(env.store, { now })
    assert.equal(q1.length, 2)
    assert.ok(q1.every((c) => c.queueKind === 'new'))
    assert.ok(q1.every((c) => !('answer' in c)), '到期列表不返回答案，需用户主动显示')
    const q1Again = env.study.dueQueue(env.store, { now })
    assert.deepEqual(q1Again.map((c) => c.id), q1.map((c) => c.id), '固定 now 下新卡顺序必须确定')

    // 仅查看卡片/答案不改变调度状态。
    const beforeReveal = env.study.getCardForStore(env.store, q1[0].id, { now })
    env.study.getCardForStore(env.store, q1[0].id, { now })
    env.study.getCardForStore(env.store, q1[0].id, { now })
    const afterReveal = env.study.getCardForStore(env.store, q1[0].id, { now })
    assert.equal(afterReveal.state, beforeReveal.state)
    assert.equal(afterReveal.due, beforeReveal.due)
    assert.equal(afterReveal.reps, 0)
    assert.equal(env.study.status(env.store, now).totalReviews, 0)

    // 用户确认评分后才更新。
    const r1 = env.study.submitReview(env.store, { cardId: q1[0].id, rating: 3, now })
    assert.equal(r1.reviewLog.rating, 3)
    assert.equal(r1.card.reps, 1)
    assert.equal(r1.card.state, CARD_STATES.review)
    assert.equal(r1.card.due, now + 3 * DAY)
    assert.equal(r1.card.stability, 3.173)
    assert.equal(r1.status.newDoneToday, 1)
    assert.equal(r1.status.newAvailable, 1)
    const q2 = env.study.dueQueue(env.store, { now })
    assert.equal(q2.length, 1)
    assert.equal(q2[0].id, q1[1].id)
    assert.equal(q2[0].queueKind, 'new')
    const r2 = env.study.submitReview(env.store, { cardId: q2[0].id, rating: 3, now })
    assert.equal(r2.status.newDoneToday, 2)
    assert.equal(r2.status.newAvailable, 0)
    assert.equal(env.study.dueQueue(env.store, { now }).length, 0)

    // 第二天：新卡上限重置，前一天已复习的卡仍是新的一天前的状态。
    const day2 = now + DAY
    status = env.study.status(env.store, day2)
    assert.equal(status.newDoneToday, 0)
    assert.equal(status.newAvailable, 2)
    assert.equal(status.newEligible, 3)
    const day2Queue = env.study.dueQueue(env.store, { now: day2 })
    assert.equal(day2Queue.length, 2)
    assert.ok(day2Queue.every((c) => c.queueKind === 'new'))

    // 第三天：已复习的两张卡到期；每日复习上限生效。
    const day3 = now + 3 * DAY + 60 * 60 * 1000
    status = env.study.status(env.store, day3)
    assert.equal(status.dueCount, 2)
    assert.equal(status.overdueCount, 0)
    assert.equal(status.dueTodayCount, 2)
    assert.equal(status.newAvailable, 2)
    env.study.setSettings({ reviewsPerDay: 1 })
    const limited = env.study.dueQueue(env.store, { now: day3 })
    assert.equal(limited.length, 3, '1 张到期复习 + 2 张新卡')
    assert.deepEqual(limited.map((c) => c.queueKind), ['due', 'new', 'new'])
    const expectedDueFirst = [q1[0].id, q1[1].id]
    assert.ok(expectedDueFirst.includes(limited[0].id))

    // 逾期两天后到期卡仍必须出现，并按到期时间优先排序。
    const day5 = now + 5 * DAY + 60 * 60 * 1000
    env.study.setSettings({ reviewsPerDay: 100 })
    status = env.study.status(env.store, day5)
    assert.equal(status.dueCount, 2)
    assert.equal(status.overdueCount, 2)
    const overdueQueue = env.study.dueQueue(env.store, { now: day5 })
    const overdueCards = overdueQueue.filter((c) => c.queueKind === 'overdue')
    assert.equal(overdueCards.length, 2, '逾期卡不能消失')
    assert.equal(overdueQueue[0].queueKind, 'overdue', '到期/逾期卡应优先于新卡')
    assert.ok(overdueQueue[0].due <= overdueQueue[1].due)
  } finally { cleanup(env) }
})

test('复习状态持久化：关闭并重新打开数据库后 FSRS 字段和当日统计保持', () => {
  const env = makeEnv()
  try {
    const now = LOCAL_NOON(10)
    seedNote(env.store, {
      videoId: 'BV1:1', subjectId: 'sub_front', title: 'React Hooks 实战', noteUpdatedAt: now,
      evidence: [{ id: 'T1', kind: 'transcript', text: '依赖数组决定 effect 何时重新执行。', timeMs: 60000 }],
      note: verifiedQuestionsNote({ questions: [{ question: '依赖数组的作用是什么？', answer: '依赖数组决定 effect 何时重新执行。' }] }),
    })
    env.study.generateLocal(env.store, { now })
    const card = env.study.dueQueue(env.store, { now })[0]
    const reviewed = env.study.submitReview(env.store, { cardId: card.id, rating: 4, now })
    assert.equal(reviewed.card.stability, 15.69105)
    assert.equal(reviewed.card.reps, 1)
    assert.ok(reviewed.card.due > now)

    env.study.close()
    const reopened = new StudyStore(join(env.base, 'data', 'study.sqlite'))
    try {
      const restored = reopened.getCardForStore(env.store, card.id, { now })
      assert.equal(restored.state, reviewed.card.state)
      assert.equal(restored.due, reviewed.card.due)
      assert.equal(restored.stability, reviewed.card.stability)
      assert.equal(restored.difficulty, reviewed.card.difficulty)
      assert.equal(restored.reps, 1)
      assert.equal(restored.lapses, 0)
      assert.equal(restored.lastReviewAt, now)
      const status = reopened.status(env.store, now)
      assert.equal(status.totalReviews, 1)
      assert.equal(status.todayReviewed, 1)
      assert.equal(status.streakDays, 1)
      assert.equal(status.todayRatings[4], 1)
      assert.equal(reopened.dueQueue(env.store, { now }).length, 0)
    } finally { reopened.close() }
  } finally {
    // env.study 已手动关闭
    env.study = null
    cleanup(env)
  }
})

test('卡片来源可追溯，旧笔记标尚未核验，矛盾/证据不足内容不制卡，重新生成保留 FSRS 进度', () => {
  const env = makeEnv()
  try {
    const now = LOCAL_NOON(10)
    seedNote(env.store, {
      videoId: 'BV1:1', subjectId: 'sub_front', subjectName: '前端开发', title: 'React Hooks 实战', part: '基础', noteUpdatedAt: now,
      evidence: [{ id: 'T1', kind: 'transcript', text: '依赖数组决定 effect 何时重新执行。', timeMs: 60000, toMs: 65000 }],
      note: verifiedQuestionsNote({ questions: [{ question: '依赖数组的作用是什么？', answer: '依赖数组决定 effect 何时重新执行。' }] }),
    })
    // 旧笔记：没有 verification 字段。
    seedNote(env.store, {
      videoId: 'BV2:1', subjectId: 'sub_front', subjectName: '前端开发', title: '旧版 Hooks 笔记', noteUpdatedAt: now,
      evidence: [{ id: 'T1', kind: 'transcript', text: 'Hook 让函数组件可以复用状态逻辑。', timeMs: 20000, toMs: 25000 }],
      note: {
        summary: '旧笔记摘要', takeaways: [], keywords: ['Hooks'],
        sections: [{ title: 'Hooks', points: [{ text: 'Hook 让函数组件可以复用状态逻辑。', evidenceIds: ['T1'] }], extensions: [] }],
        pitfalls: [], audienceInsights: [],
        reviewQuestions: [{ question: 'Hook 让函数组件能做什么？', answer: '让函数组件可以复用状态逻辑。' }],
      },
    })
    // 含矛盾/证据不足的复习题笔记。
    seedNote(env.store, {
      videoId: 'BV3:1', subjectId: 'sub_front', subjectName: '前端开发', title: '有问题的笔记', noteUpdatedAt: now,
      evidence: [{ id: 'T1', kind: 'transcript', text: 'Hook 让函数组件可以复用状态逻辑。', timeMs: 30000 }],
      note: verifiedQuestionsNote({
        questions: [
          { question: '被矛盾的题目？', answer: '这是与证据矛盾的内容。' },
          { question: '证据不足的题目？', answer: '这是证据不足的内容。' },
        ],
        verificationStatus: 'needs_review',
        claimStatuses: { 0: 'contradicted', 1: 'unsupported' },
      }),
    })
    const result = env.study.generateLocal(env.store, { now })
    assert.equal(result.created, 2, '只应为已核验复习题和旧笔记复习题制卡，矛盾/证据不足题目不生成')
    const cards = env.study.listCards(env.store, { filter: 'all' })
    const verifiedCard = cards.find((c) => c.videoId === 'BV1:1')
    assert.ok(verifiedCard)
    assert.equal(verifiedCard.sourceType, 'review_question')
    assert.equal(verifiedCard.subject, '前端开发')
    assert.equal(verifiedCard.lessonTitle, 'React Hooks 实战 · 基础')
    assert.equal(verifiedCard.sectionTitle, '依赖数组')
    assert.equal(verifiedCard.timeMs, 60000)
    assert.equal(verifiedCard.timeLabel, '1:00')
    assert.deepEqual(verifiedCard.evidenceIds, ['T1'])
    assert.equal(verifiedCard.verificationStatus, 'verified')
    assert.equal(verifiedCard.verificationLabel, '证据已核验')
    assert.ok(verifiedCard.concepts.includes('依赖数组'))
    assert.equal(verifiedCard.warning, '')
    const oldCard = cards.find((c) => c.videoId === 'BV2:1')
    assert.ok(oldCard)
    assert.equal(oldCard.verificationStatus, 'unverified')
    assert.equal(oldCard.verificationLabel, '尚未核验')
    assert.match(oldCard.warning, /尚未核验/)
    assert.equal(oldCard.sectionTitle, 'Hooks')
    assert.equal(oldCard.timeMs, 20000)
    assert.ok(!cards.some((c) => c.videoId === 'BV3:1'), '矛盾/证据不足内容不能制卡')

    // 重新生成：已复习卡片的 FSRS 状态不能被重置。
    const due = env.study.dueQueue(env.store, { now })
    const target = due.find((c) => c.id === verifiedCard.id)
    const reviewed = env.study.submitReview(env.store, { cardId: target.id, rating: 3, now })
    const beforeDue = reviewed.card.due
    const regenerated = env.study.generateLocal(env.store, { now: now + 5000 })
    assert.equal(regenerated.created, 0)
    assert.ok(regenerated.kept >= 2)
    const persisted = env.study.getCardForStore(env.store, verifiedCard.id, { now: now + 5000 })
    assert.equal(persisted.due, beforeDue)
    assert.equal(persisted.stability, reviewed.card.stability)
    assert.equal(persisted.reps, 1)

    // 没有复习题的已核验笔记可从关键结论制卡，仍带来源和证据。
    seedNote(env.store, {
      videoId: 'BV4:1', subjectId: 'sub_front', subjectName: '前端开发', title: '关键结论笔记', noteUpdatedAt: now + 6000,
      evidence: [{ id: 'T1', kind: 'transcript', text: '状态逻辑可以抽成自定义 Hook 复用。', timeMs: 40000 }],
      note: {
        summary: '自定义 Hook', takeaways: [], keywords: ['自定义 Hook'],
        sections: [{ title: '自定义 Hook', points: [{ text: '状态逻辑可以抽成自定义 Hook 复用。', evidenceIds: ['T1'] }], extensions: [] }],
        pitfalls: [], audienceInsights: [], reviewQuestions: [],
        verification: { status: 'verified', checkedAt: 1, summary: { total: 1 }, claims: [{ kind: 'point', sectionIndex: 0, pointIndex: 0, status: 'supported', removed: false, evidenceIds: ['T1'] }] },
      },
    })
    env.study.generateLocal(env.store, { now: now + 7000, videoId: 'BV4:1' })
    const fallback = env.study.listCards(env.store, { filter: 'all' }).find((c) => c.videoId === 'BV4:1')
    assert.ok(fallback)
    assert.equal(fallback.sourceType, 'key_point')
    assert.equal(fallback.verificationStatus, 'verified')
    assert.equal(fallback.timeMs, 40000)
    assert.ok(fallback.question.includes('自定义 Hook'))
  } finally { cleanup(env) }
})

test('删除或重新整理笔记后卡片过期并退出复习队列，卡片的暂停/恢复/删除与统计正确', () => {
  const env = makeEnv()
  try {
    const now = LOCAL_NOON(10)
    const makeNote = (id, question, answer, title, updated) => seedNote(env.store, {
      videoId: id, subjectId: 'sub_front', subjectName: '前端开发', title, noteUpdatedAt: updated,
      evidence: [{ id: 'T1', kind: 'transcript', text: answer, timeMs: 5000 }],
      note: verifiedQuestionsNote({ questions: [{ question, answer }], title, pointText: answer, evidenceText: answer }),
    })
    makeNote('BV1:1', '依赖数组作用？', '依赖数组决定 effect 何时重新执行。', '依赖数组', now)
    makeNote('BV2:1', 'Hook 作用？', 'Hook 让函数组件复用状态逻辑。', 'Hooks', now)
    makeNote('BV3:1', '状态复用？', '自定义 Hook 可以复用状态逻辑。', '状态复用', now)
    env.study.generateLocal(env.store, { now })
    let cards = env.study.listCards(env.store, { filter: 'all' })
    assert.equal(cards.length, 3)
    const cardA = cards.find((c) => c.videoId === 'BV1:1')
    const cardB = cards.find((c) => c.videoId === 'BV2:1')
    const cardC = cards.find((c) => c.videoId === 'BV3:1')

    // 暂停与恢复。
    env.study.pauseCard(env.store, cardC.id, true, now)
    let status = env.study.status(env.store, now)
    assert.equal(status.pausedCards, 1)
    assert.equal(status.activeCards, 2)
    assert.equal(status.newAvailable, 2)
    let queue = env.study.dueQueue(env.store, { now })
    assert.ok(!queue.some((c) => c.id === cardC.id))
    env.study.pauseCard(env.store, cardC.id, false, now)
    status = env.study.status(env.store, now)
    assert.equal(status.pausedCards, 0)
    assert.equal(status.activeCards, 3)
    queue = env.study.dueQueue(env.store, { now })
    assert.ok(queue.some((c) => c.id === cardC.id))

    // 连续天数：第 1 天与第 2 天复习，第 4 天再复习会中断 streak；无复习当天但昨天有复习仍保留 streak。
    env.study.submitReview(env.store, { cardId: cardA.id, rating: 3, now })
    env.study.submitReview(env.store, { cardId: cardB.id, rating: 4, now: now + DAY })
    let streakStatus = env.study.status(env.store, now + DAY)
    assert.equal(streakStatus.streakDays, 2)
    assert.equal(streakStatus.todayReviewed, 1)
    assert.equal(streakStatus.totalReviews, 2)
    assert.equal(streakStatus.todayRatings[4], 1)
    assert.equal(env.study.status(env.store, now + 2 * DAY).streakDays, 2, '今天没复习但昨天和前天连续复习过，连续天数仍保留到昨天')
    env.study.submitReview(env.store, { cardId: cardC.id, rating: 1, now: now + 3 * DAY })
    streakStatus = env.study.status(env.store, now + 3 * DAY)
    assert.equal(streakStatus.streakDays, 1, '中间断掉一天后连续天数从当前重新计算')
    assert.equal(env.study.status(env.store, now + 5 * DAY).streakDays, 0)

    // 重新整理笔记一：旧卡片过期并退出队列；重新生成后新卡片可用，旧进度重置。
    const updatedAt = now + 6 * DAY
    makeNote('BV1:1', '依赖数组作用（新版）？', '依赖数组决定 effect 重新执行的时机。', '依赖数组（新版）', updatedAt)
    env.study.reconcile(env.store, updatedAt)
    const expiredA = env.study.getCardForStore(env.store, cardA.id, { now: updatedAt })
    assert.equal(expiredA.expired, true)
    assert.match(expiredA.expiredReason, /重新生成|已更新/)
    assert.throws(() => env.study.submitReview(env.store, { cardId: cardA.id, rating: 3, now: updatedAt }), /来源笔记已删除或已更新|已更新/)
    const queueAfterUpdate = env.study.dueQueue(env.store, { now: updatedAt })
    assert.ok(!queueAfterUpdate.some((c) => c.id === cardA.id), '过期卡片不能继续出现在正常复习队列')
    const regen = env.study.generateLocal(env.store, { now: updatedAt, videoId: 'BV1:1' })
    assert.ok(regen.created >= 1)
    const newA = env.study.listCards(env.store, { filter: 'all' }).find((c) => c.videoId === 'BV1:1' && !c.expired)
    assert.ok(newA)
    assert.notEqual(newA.id, cardA.id)
    assert.equal(newA.reps, 0)
    const oldAfterRegen = env.study.getCardForStore(env.store, cardA.id, { now: updatedAt })
    assert.equal(oldAfterRegen.expired, true, '重新整理后的旧卡片仍应标记过期而不是悄悄复用旧答案')
    assert.ok(env.study.dueQueue(env.store, { now: updatedAt }).some((c) => c.id === newA.id))

    // 删除笔记二：卡片标记过期，不出现在队列，不能评分。
    env.store.db.prepare('DELETE FROM notes WHERE video_id = ?').run('BV2:1')
    env.study.reconcile(env.store, updatedAt)
    const expiredB = env.study.getCardForStore(env.store, cardB.id, { now: updatedAt })
    assert.equal(expiredB.expired, true)
    assert.match(expiredB.expiredReason, /来源笔记已删除/)
    assert.ok(!env.study.dueQueue(env.store, { now: updatedAt }).some((c) => c.id === cardB.id))
    assert.throws(() => env.study.submitReview(env.store, { cardId: cardB.id, rating: 3, now: updatedAt }), /来源笔记已删除或已更新/)

    // 删除卡片（不再复习）：从列表移除，删除其复习记录，保留原笔记，且重新生成不会复活已删除卡片。
    const beforeTotalReviews = env.study.status(env.store, updatedAt).totalReviews
    const deleted = env.study.deleteCard(env.store, cardC.id, updatedAt)
    assert.equal(deleted.deleted, true)
    assert.equal(env.study.getCard(cardC.id), null)
    assert.equal(env.study.status(env.store, updatedAt).totalReviews, beforeTotalReviews - 1, '删除卡片同时清理该卡片的复习记录')
    assert.ok(env.store.getNote('BV3:1'), '删除卡片不能删除原笔记')
    env.study.generateLocal(env.store, { now: updatedAt + 1000, videoId: 'BV3:1' })
    assert.ok(!env.study.listCards(env.store, { filter: 'all' }).some((c) => c.id === cardC.id), '已删除卡片不应被重新生成复活')
    const inactive = env.study.listCards(env.store, { filter: 'inactive' })
    assert.ok(inactive.some((c) => c.id === cardA.id && c.expired))
    assert.ok(inactive.some((c) => c.id === cardB.id && c.expired))
  } finally { cleanup(env) }
})

test('AI 生成卡片：校验证据与内容，失败/坏 JSON/超时保留已有卡片、笔记、知识库与图谱', async () => {
  const env = makeEnv()
  try {
    const now = LOCAL_NOON(10)
    seedNote(env.store, {
      videoId: 'BV1:1', subjectId: 'sub_front', subjectName: '前端开发', title: 'React Hooks 实战', part: '基础', noteUpdatedAt: now,
      evidence: [{ id: 'T1', kind: 'transcript', text: '依赖数组决定 effect 何时重新执行。', timeMs: 60000 }],
      note: verifiedQuestionsNote({ questions: [{ question: '依赖数组的作用是什么？', answer: '依赖数组决定 effect 何时重新执行。' }] }),
    })
    // 已有本地卡片和一次评分形成既定 FSRS 状态。
    env.study.generateLocal(env.store, { now })
    const existing = env.study.dueQueue(env.store, { now })[0]
    env.study.submitReview(env.store, { cardId: existing.id, rating: 3, now })
    const existingState = env.study.getCardForStore(env.store, existing.id, { now })
    const notesBefore = env.store.db.prepare('SELECT video_id, note, evidence, updated_at FROM notes ORDER BY video_id').all()

    // 知识库索引与图谱已存在。
    const kb = new KbIndex(join(env.base, 'data', 'kb-index.sqlite'))
    const graph = new KnowledgeGraph(join(env.base, 'data', 'knowledge-graph.sqlite'))
    try {
      kb.sync(env.store)
      assert.ok(kb.search('依赖数组').results.length > 0)
      await new GraphBuilder({
        store: env.store, graph, analyzer: { async complete() { return JSON.stringify({ concepts: [{ name: '依赖数组', aliases: [], definition: '决定执行时机', sectionIndex: 0, evidenceIds: ['T1'] }], relations: [] }) } },
      }).build()
      const graphBefore = graph.stats()
      assert.ok(graph.searchConcepts('依赖数组').length === 1)

      const assertUnchanged = (expectedCards = 1) => {
        const after = env.study.getCardForStore(env.store, existing.id, { now })
        assert.equal(after.reps, existingState.reps)
        assert.equal(after.due, existingState.due)
        assert.equal(after.stability, existingState.stability)
        assert.equal(after.difficulty, existingState.difficulty)
        assert.equal(after.lapses, existingState.lapses)
        assert.equal(env.study.listCards(env.store, { filter: 'all' }).length, expectedCards)
        const notesAfter = env.store.db.prepare('SELECT video_id, note, evidence, updated_at FROM notes ORDER BY video_id').all()
        assert.equal(JSON.stringify(notesAfter), JSON.stringify(notesBefore))
        assert.ok(kb.search('依赖数组').results.length > 0, 'AI 生成失败不影响原有知识库检索')
        const graphAfter = graph.stats()
        assert.equal(graphAfter.nodes, graphBefore.nodes)
        assert.equal(graphAfter.edges, graphBefore.edges)
        assert.ok(graph.searchConcepts('依赖数组').length === 1, 'AI 生成失败不影响已有图谱')
      }

      const throwing = { async complete() { throw new Error('连接被重置') } }
      await assert.rejects(() => env.study.generateWithModel(env.store, throwing, { now, timeoutMs: 2000 }), /模型调用失败/)
      assertUnchanged()

      const badJson = { async complete() { return 'not json at all' } }
      await assert.rejects(() => env.study.generateWithModel(env.store, badJson, { now, timeoutMs: 2000 }), /AI 题目生成失败/)
      assertUnchanged()

      const hanging = { async complete() { return new Promise(() => {}) } }
      const started = Date.now()
      await assert.rejects(() => env.study.generateWithModel(env.store, hanging, { now, timeoutMs: 80 }), /超时/)
      assert.ok(Date.now() - started < 3000)
      assertUnchanged()

      // 成功响应：有效题目入库，伪造证据/无依据题目被丢弃，来源与核验状态可追溯。
      const good = {
        async complete({ prompt }) {
          assert.match(prompt, /生成复习卡片/)
          assert.match(prompt, /\[T1\]/)
          assert.ok(!prompt.includes('完整笔记以外的内容'))
          return JSON.stringify({
            cards: [
              { question: '为什么依赖数组变化会重新执行 effect？', answer: '因为依赖数组决定 effect 何时重新执行。', sectionIndex: 0, evidenceIds: ['T1'] },
              { question: '伪造证据的题目是什么？', answer: '使用了不存在的证据编号。', sectionIndex: 0, evidenceIds: ['T999'] },
              { question: '编造概念？', answer: '完全不在资料里的内容。', sectionIndex: 0, evidenceIds: [] },
            ],
          })
        },
      }
      const aiResult = await env.study.generateWithModel(env.store, good, { now: now + 1000, timeoutMs: 2000 })
      assert.equal(aiResult.created, 1)
      assert.ok(aiResult.skipped >= 2)
      const cards = env.study.listCards(env.store, { filter: 'all' })
      assert.equal(cards.length, 2)
      const aiCard = cards.find((c) => c.sourceType === 'ai_generated')
      assert.ok(aiCard)
      assert.equal(aiCard.videoId, 'BV1:1')
      assert.equal(aiCard.verificationStatus, 'verified')
      assert.equal(aiCard.verificationLabel, '证据已核验')
      assert.deepEqual(aiCard.evidenceIds, ['T1'])
      assert.equal(aiCard.timeMs, 60000)
      assert.equal(aiCard.sectionTitle, '依赖数组')
      // AI 新增卡片不改变已有卡片的 FSRS 状态。
      const still = env.study.getCardForStore(env.store, existing.id, { now })
      assert.equal(still.due, existingState.due)
      assert.equal(still.reps, existingState.reps)
      await assert.rejects(() => env.study.generateWithModel(env.store, null, { now }), /尚未配置可用的文字模型/)
      assertUnchanged(2)
    } finally { graph.close(); kb.close() }
  } finally { cleanup(env) }
})

test('后台 API：复习接口校验、token 头保护、卡片流程、暂停/恢复/删除、设置与笔记不变', async (t) => {
  const base = tempRoot('study-daemon')
  const store = new TraceStore(join(base, 'data', 'coursetrace.db'))
  addSubject(store, 'sub_front', '前端开发')
  seedNote(store, {
    videoId: 'BV1:1', bvid: 'BV1', cid: '1', title: 'React Hooks 实战', subjectId: 'sub_front', noteUpdatedAt: 1000,
    evidence: [{ id: 'T1', kind: 'transcript', text: '依赖数组决定 effect 何时重新执行。', timeMs: 60000 }],
    note: verifiedQuestionsNote({ questions: [{ question: '依赖数组的作用是什么？', answer: '依赖数组决定 effect 何时重新执行。' }] }),
  })
  store.close()
  const daemon = new CourseTraceDaemon({
    dataDir: join(base, 'data'), libraryDir: join(base, 'lib'), appPort: 8797,
    observationEnabled: false, transcription: 'off', studyTimeoutMs: 5000,
  })
  t.after(async () => {
    try { await daemon.stop() } catch { /* ignore */ }
    removeTemp(base)
  })
  const { url } = await daemon.start()
  assert.match(url, /^http:\/\/127\.0\.0\.1:/)
  const notesBefore = daemon.store.db.prepare('SELECT video_id, note, evidence, updated_at FROM notes ORDER BY video_id').all()
  const docsBefore = daemon.store.db.prepare('SELECT COUNT(*) AS n FROM documents').get().n
  let aiMode = 'ok'
  const fakeModel = {
    calls: [],
    async complete({ prompt }) {
      this.calls.push(prompt)
      if (!prompt.includes('生成复习卡片')) throw new Error('unexpected prompt')
      if (aiMode === 'throw') throw new Error('模型连接失败')
      if (aiMode === 'bad') return '坏 JSON'
      return JSON.stringify({ cards: [{ question: '依赖数组变化时 effect 会怎样？', answer: '依赖数组决定 effect 何时重新执行。', sectionIndex: 0, evidenceIds: ['T1'] }] })
    },
  }
  daemon.analyzer = fakeModel
  daemon.service.analyzer = fakeModel

  // 未带本地应用头或错误 JSON 头一律 403。
  for (const [method, path, body] of [
    ['POST', '/api/study/cards/generate', { mode: 'local' }],
    ['POST', '/api/study/review', { cardId: 'x', rating: 3 }],
    ['PATCH', '/api/study/settings', { newPerDay: 1 }],
    ['DELETE', '/api/study/cards/x', {}],
  ]) {
    const res = await fetch(url + path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    assert.equal(res.status, 403, `${method} ${path} 必须校验本地请求头`)
  }

  let state = await (await fetch(url + '/api/study/status')).json()
  assert.equal(state.ok, true)
  assert.equal(state.study.totalCards, 0)
  assert.equal(state.study.fsrsVersion, 'FSRS-5')
  assert.deepEqual(state.study.settings, { newPerDay: 20, reviewsPerDay: 100 })
  const due0 = await (await fetch(url + '/api/study/due')).json()
  assert.equal(due0.ok, true)
  assert.deepEqual(due0.cards, [])

  const generated = await (await fetch(url + '/api/study/cards/generate', { method: 'POST', headers: HEADERS, body: JSON.stringify({ mode: 'local' }) })).json()
  assert.equal(generated.ok, true)
  assert.equal(generated.mode, 'local')
  assert.ok(generated.result.created >= 1)
  assert.ok(generated.study.totalCards >= 1)
  assert.ok(existsSync(join(base, 'data', 'study.sqlite')))
  const libFiles = existsSync(join(base, 'lib')) ? readdirSync(join(base, 'lib')) : []
  assert.ok(!libFiles.some((f) => /study|sqlite/.test(f)), '复习数据库不能写入课程库')

  const due = await (await fetch(url + '/api/study/due')).json()
  assert.equal(due.ok, true)
  assert.ok(due.cards.length >= 1)
  const card = due.cards[0]
  assert.equal(card.videoId, 'BV1:1')
  assert.equal(card.verificationStatus, 'verified')
  assert.equal(card.queueKind, 'new')
  assert.ok(!('answer' in card), '到期接口不能提前返回答案')

  const detail1 = await (await fetch(url + `/api/study/cards/${card.id}`)).json()
  assert.equal(detail1.ok, true)
  assert.equal(detail1.card.answer, '依赖数组决定 effect 何时重新执行。')
  const beforeReveal = await (await fetch(url + `/api/study/cards/${card.id}`)).json()
  assert.equal(beforeReveal.card.reps, 0)
  const afterRevealStatus = await (await fetch(url + '/api/study/status')).json()
  assert.equal(afterRevealStatus.study.totalReviews, 0, '只看答案不会产生复习记录')

  const badRating = await fetch(url + '/api/study/review', { method: 'POST', headers: HEADERS, body: JSON.stringify({ cardId: card.id, rating: 9 }) })
  assert.equal(badRating.status, 400)
  const missingReview = await fetch(url + '/api/study/review', { method: 'POST', headers: HEADERS, body: JSON.stringify({ cardId: 'nope', rating: 3 }) })
  assert.equal(missingReview.status, 400)
  const reviewedRes = await fetch(url + '/api/study/review', { method: 'POST', headers: HEADERS, body: JSON.stringify({ cardId: card.id, rating: 3 }) })
  assert.equal(reviewedRes.status, 200)
  const reviewed = await reviewedRes.json()
  assert.equal(reviewed.ok, true)
  assert.equal(reviewed.card.reps, 1)
  assert.equal(reviewed.card.state, 2)
  assert.equal(reviewed.card.lapses, 0)
  assert.ok(reviewed.card.due > Date.now())
  assert.equal(reviewed.reviewLog.rating, 3)
  assert.equal(reviewed.study.todayReviewed, 1)
  assert.equal(reviewed.study.totalReviews, 1)
  const dueAfter = await (await fetch(url + '/api/study/due')).json()
  assert.ok(!dueAfter.cards.some((c) => c.id === card.id), '评分后到期时间在未来，不应立即回到队列')

  // 每日上限设置与校验。
  const settingsBad = await fetch(url + '/api/study/settings', { method: 'PATCH', headers: HEADERS, body: JSON.stringify({ newPerDay: 999 }) })
  assert.equal(settingsBad.status, 400)
  const settings = await (await fetch(url + '/api/study/settings', { method: 'PATCH', headers: HEADERS, body: JSON.stringify({ newPerDay: 3, reviewsPerDay: 5 }) })).json()
  assert.equal(settings.ok, true)
  assert.deepEqual(settings.settings, { newPerDay: 3, reviewsPerDay: 5 })
  assert.equal(settings.study.newPerDay, 3)

  // 暂停 -> 不在队列、列表可见；恢复 -> 回到队列。
  const secondCard = (await (await fetch(url + '/api/study/status')).json()).study // 确保状态可读
  assert.equal(secondCard.totalCards, 1)
  const paused = await (await fetch(url + `/api/study/cards/${card.id}/pause`, { method: 'POST', headers: HEADERS, body: JSON.stringify({ paused: true }) })).json()
  assert.equal(paused.ok, true)
  assert.equal(paused.card.paused, true)
  assert.equal(paused.study.pausedCards, 1)
  const inactive = await (await fetch(url + '/api/study/cards?filter=inactive')).json()
  assert.ok(inactive.cards.some((c) => c.id === card.id))
  const pausedReview = await fetch(url + '/api/study/review', { method: 'POST', headers: HEADERS, body: JSON.stringify({ cardId: card.id, rating: 3 }) })
  assert.equal(pausedReview.status, 400)
  const resumed = await (await fetch(url + `/api/study/cards/${card.id}/pause`, { method: 'POST', headers: HEADERS, body: JSON.stringify({ paused: false }) })).json()
  assert.equal(resumed.card.paused, false)
  assert.equal(resumed.study.pausedCards, 0)

  // AI 生成失败：保留已有卡片和状态，显示错误。
  const beforeAi = await (await fetch(url + `/api/study/cards/${card.id}`)).json()
  aiMode = 'throw'
  const aiStart = await (await fetch(url + '/api/study/cards/generate', { method: 'POST', headers: HEADERS, body: JSON.stringify({ mode: 'ai' }) })).json()
  assert.equal(aiStart.ok, true)
  let status = null
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 100))
    status = await (await fetch(url + '/api/study/status')).json()
    if (!status.study.generate.running) break
  }
  assert.equal(status.study.generate.running, false)
  assert.match(status.study.generate.error, /模型调用失败/)
  assert.equal(status.study.totalCards, 1)
  const afterFailure = await (await fetch(url + `/api/study/cards/${card.id}`)).json()
  assert.equal(afterFailure.card.reps, beforeAi.card.reps)
  assert.equal(afterFailure.card.due, beforeAi.card.due)
  assert.equal(afterFailure.card.stability, beforeAi.card.stability)
  const notesAfterFailure = daemon.store.db.prepare('SELECT video_id, note, evidence, updated_at FROM notes ORDER BY video_id').all()
  assert.equal(JSON.stringify(notesAfterFailure), JSON.stringify(notesBefore))

  // AI 生成成功。
  aiMode = 'ok'
  const aiOkStart = await (await fetch(url + '/api/study/cards/generate', { method: 'POST', headers: HEADERS, body: JSON.stringify({ mode: 'ai' }) })).json()
  assert.equal(aiOkStart.ok, true)
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 100))
    status = await (await fetch(url + '/api/study/status')).json()
    if (!status.study.generate.running) break
  }
  assert.equal(status.study.generate.running, false)
  assert.equal(status.study.generate.error, '')
  assert.equal(status.study.totalCards, 2)
  const allCards = await (await fetch(url + '/api/study/cards?filter=all')).json()
  assert.ok(allCards.cards.some((c) => c.sourceType === 'ai_generated' && c.verificationStatus === 'verified'))

  // 删除卡片：不影响原笔记、文档和数据库文件位置。
  const deleteRes = await (await fetch(url + `/api/study/cards/${card.id}`, { method: 'DELETE', headers: HEADERS, body: '{}' })).json()
  assert.equal(deleteRes.ok, true)
  assert.equal(deleteRes.study.totalCards, 1)
  const notesAfter = daemon.store.db.prepare('SELECT video_id, note, evidence, updated_at FROM notes ORDER BY video_id').all()
  assert.equal(JSON.stringify(notesAfter), JSON.stringify(notesBefore), '复习操作不能修改原笔记')
  assert.equal(daemon.store.db.prepare('SELECT COUNT(*) AS n FROM documents').get().n, docsBefore)
})

test('页面包含独立复习面板、先看问题再显示答案与四档评分交互逻辑', () => {
  const html = readFileSync(join(root, 'public', 'index.html'), 'utf8')
  const app = readFileSync(join(root, 'public', 'app.js'), 'utf8')
  const css = readFileSync(join(root, 'public', 'style.css'), 'utf8')
  for (const id of ['studyBadge', 'studyGenerate', 'studyGenerateAi', 'studyStart', 'studySession', 'studyQuestion', 'studyReveal', 'studyAnswerBox', 'studyOpenNote', 'studyNewPerDay', 'studyReviewsPerDay', 'studySummary', 'studyCards']) {
    assert.match(html, new RegExp(`id="${id}"`))
  }
  assert.equal((html.match(/class="study-rate /g) || []).length, 4, '必须有四档评分按钮')
  for (const label of ['重来', '困难', '良好', '简单', 'Again', 'Hard', 'Good', 'Easy']) assert.ok(html.includes(label), `缺少评分文案：${label}`)
  assert.match(html, /id="studyAnswerBox" class="study-answer-box" hidden/)
  assert.match(app, /function startStudySession/)
  assert.match(app, /function revealStudyAnswer/)
  assert.match(app, /function submitStudyRating/)
  assert.match(app, /\/api\/study\/review/)
  assert.match(app, /\/api\/study\/cards\/generate/)
  assert.match(app, /openAskSource\(\{ videoId: card\.videoId/)
  assert.match(css, /\.study-panel/)
  assert.match(css, /\.study-ratings/)
  assert.match(css, /\.study-answer-box/)
})
