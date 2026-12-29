import test from 'node:test'
import assert from 'node:assert/strict'
import { chooseSummaryTarget, lessonDisplayTitle } from '../public/summary-select.js'

test('知识总结跟随正在看的视频，不用上一篇笔记顶替当前课程', () => {
  const current = { matched: true, title: '什么是模拟信号？数字信号？', videoId: null }
  // 已看到当前视频，但还没确认它属于哪篇笔记：必须显示确认中，不能展示旧 BFS 终版。
  assert.deepEqual(chooseSummaryTarget({ current, latestNoteId: 'old-bfs' }), { kind: 'pending-current', title: current.title })
  // 已确认当前视频对应的笔记时，优先于最近笔记。
  assert.deepEqual(chooseSummaryTarget({ current: { ...current, videoId: 'current-signal', matched: true }, latestNoteId: 'old-bfs' }), { kind: 'note', videoId: 'current-signal' })
  // 有任务正在流式整理时，显示进度与实时草稿。
  assert.deepEqual(chooseSummaryTarget({ hasActiveJob: true, current: { matched: false }, latestNoteId: 'old-bfs' }), { kind: 'progress' })
  // 用户主动点开旧笔记查看时，尊重用户选择。
  assert.deepEqual(chooseSummaryTarget({ selectedVideoId: 'picked-note', hasActiveJob: true, current: { ...current, videoId: 'current-signal' }, latestNoteId: 'old-bfs' }), { kind: 'note', videoId: 'picked-note' })
  // 不在看课程时，才回退到知识库最近的一篇。
  assert.deepEqual(chooseSummaryTarget({ current: { matched: false }, latestNoteId: 'old-bfs' }), { kind: 'note', videoId: 'old-bfs' })
  assert.deepEqual(chooseSummaryTarget({ current: { matched: false }, latestNoteId: null }), { kind: 'empty' })
  assert.deepEqual(
    chooseSummaryTarget({ current: { matched: true, title: '线性代数', part: '1.2 n阶行列式' }, latestNoteId: 'old-lesson' }),
    { kind: 'pending-current', title: '线性代数 · 1.2 n阶行列式' },
  )
  assert.equal(lessonDisplayTitle('线性代数', '1.2 n阶行列式'), '线性代数 · 1.2 n阶行列式')
  assert.equal(lessonDisplayTitle('线性代数', ''), '线性代数')
  assert.equal(lessonDisplayTitle('1.2 n阶行列式', '1.2 n阶行列式'), '1.2 n阶行列式')
  assert.equal(lessonDisplayTitle('线性代数 · 1.2 n阶行列式', '1.2 n阶行列式'), '线性代数 · 1.2 n阶行列式')
})
