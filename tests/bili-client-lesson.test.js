import test from 'node:test'
import assert from 'node:assert/strict'
import { applyClientLesson, currentLessonFromHistoryText, snappyDecompress } from '../lib/bili-client-lesson.js'

test('解压 B 站客户端 LevelDB 使用的 Snappy 字面量和重叠复制', () => {
  assert.equal(snappyDecompress(Buffer.from([5, 0x10, 104, 101, 108, 108, 111])).toString(), 'hello')
  assert.equal(snappyDecompress(Buffer.from([9, 8, 97, 98, 99, 0x16, 3, 0])).toString(), 'abcabcabc')
})

test('从客户端播放历史中取序号最大的当前项，并只把对应分 P 应用到窗口观察', () => {
  const bvid = 'BV1d7wAzsE8V'
  const earlier = JSON.stringify([
    { type: 'ugc', bvid, cid: 36629840236, page: 1, uuid: 1151 },
    { type: 'ugc', bvid, cid: 36634560035, page: 2, uuid: 1154 },
  ])
  const brokenThenNewer = '[{"type":"ugc","bvid":"BV1d7wAzsE8V"'
  const record = currentLessonFromHistoryText(`${brokenThenNewer} ${earlier}\u0000other-bytes`)
  assert.deepEqual(record, { bvid, cid: '36634560035', page: 2, uuid: 1154 })

  const observed = {
    proc: '任务管理器', title: '任务管理器', bvid: '', page: null,
    candidates: [
      { proc: 'chrome', title: 'CourseTrace · 课程助手', bvid: null, page: null },
      { proc: '哔哩哔哩', title: '《线性代数》教学视频 3.0版', bvid, page: null },
    ],
  }
  assert.equal(applyClientLesson(observed, record), observed)
  assert.equal(observed.page, null, '前台不是该视频时不改动顶层观察')
  assert.equal(observed.candidates[1].page, 2, '后台 B 站客户端候选也要带上当前分 P')
  assert.equal(observed.candidates[0].page, null)
})
