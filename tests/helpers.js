import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { resolveConfig } from '../lib/config.js'
import { TraceStore } from '../lib/db.js'
import { CourseTraceService } from '../lib/service.js'
import { findPython } from '../lib/document.js'

const here = dirname(fileURLToPath(import.meta.url))
export const root = join(here, '..')
export const scriptPath = join(root, 'scripts', 'render_docx.py')

export function tempRoot(label = 'test') {
  return mkdtempSync(join(tmpdir(), `coursetrace-${label}-`))
}

export function removeTemp(rootDir) {
  try { rmSync(rootDir, { recursive: true, force: true }) } catch { /* ignore */ }
}

export function readDocxText(file, python = findPython()) {
  const code = [
    'import sys',
    'from docx import Document',
    'd = Document(sys.argv[1])',
    'parts = [p.text for p in d.paragraphs]',
    'for t in d.tables:',
    '    for row in t.rows:',
    '        for cell in row.cells: parts.append(cell.text)',
    'print("\\n".join(parts))',
  ].join('\n')
  const r = spawnSync(python, ['-c', code, file], { encoding: 'utf8', windowsHide: true, timeout: 60000, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } })
  if (r.status !== 0) throw new Error(r.stderr || 'docx read failed')
  return r.stdout
}

export class FakeBili {
  constructor() {
    this.calls = []
    this.rows = new Map([
      ['BV1TEST', { bvid: 'BV1TEST', aid: 101, title: 'React Hooks 实战', desc: '从零理解 React Hooks 的状态与副作用，并通过小练习掌握依赖数组。', owner: '王老师', pages: [{ cid: '1101', page: 1, part: '基础', durationSec: 600 }, { cid: '1102', page: 2, part: '进阶', durationSec: 720 }], sub: ['Hook 让我们在函数组件中复用状态逻辑。', '依赖数组决定 effect 何时重新执行。'] }],
      ['BV2TEST', { bvid: 'BV2TEST', aid: 202, title: 'Python 数据分析入门', desc: '使用 Python 和表格工具完成一小组真实数据分析。', owner: '李老师', pages: [{ cid: '2201', page: 1, part: '第一讲', durationSec: 800 }], sub: ['数据分析从明确问题开始。', '先检查数据质量，再计算统计量。'] }],
      ['BV3TEST', { bvid: 'BV3TEST', aid: 303, title: '纯音乐放松合集', desc: '一段供休息时收听的纯音乐合集，没有课程讲解和知识结构。', owner: '音乐人', pages: [{ cid: '3301', page: 1, part: '纯音乐', durationSec: 300 }], sub: [] }],
      ['BV4TEST', { bvid: 'BV4TEST', aid: 404, title: 'React Hooks 实战', desc: '另一个视频，标题恰好相同但讲解的是测试和调试。', owner: '陈老师', pages: [{ cid: '4401', page: 1, part: '测试', durationSec: 500 }], sub: ['编写测试可以固定 Hooks 的行为。'] }],
    ])
  }
  async search(title) {
    this.calls.push(['search', title])
    if (title.includes('React')) return { found: true, bvid: 'BV1TEST', title: 'React Hooks 实战', similarity: 1 }
    if (title.includes('Python')) return { found: true, bvid: 'BV2TEST', title: 'Python 数据分析入门', similarity: 1 }
    return { found: false, reason: '没有足够相似的视频标题' }
  }
  async view(bvid) {
    this.calls.push(['view', bvid])
    const row = this.rows.get(bvid)
    if (!row) throw new Error('missing video ' + bvid)
    return { bvid: row.bvid, aid: row.aid, title: row.title, desc: row.desc, owner: row.owner, durationSec: row.pages[0].durationSec, stat: { view: 1000 }, pages: row.pages, tname: '知识', pubdate: 1700000000, subtitle: null }
  }
  pickPage(view, wanted) {
    return view.pages.find((p) => p.page === Number(wanted)) || view.pages[0]
  }
  async snapshot({ bvid, page }) {
    this.calls.push(['snapshot', bvid, page])
    const row = this.rows.get(bvid)
    const view = await this.view(bvid)
    const p = this.pickPage(view, page)
    return {
      fetchedAt: Date.now(), bvid, aid: row.aid, cid: p.cid, page: p.page, part: p.part,
      title: row.title, desc: row.desc, tags: ['React', 'Hooks'], owner: row.owner, durationSec: p.durationSec,
      stat: { view: 1000 }, pubdate: 1700000000, tname: '知识',
      subtitles: row.sub.map((text, i) => ({ fromMs: i * 20000, toMs: i * 20000 + 15000, text })),
      danmaku: row.sub.length ? [{ text: '这一段讲得很清楚，原来依赖数组这么重要', timeMs: 25000 }, { text: '原来如此', timeMs: 60000 }] : [],
      comments: row.sub.length ? [{ text: '请问 useEffect 的清理函数什么时候运行？', likes: 12 }] : [],
      availability: { transcript: row.sub.length > 0, danmaku: true, comments: true, danmakuCount: row.sub.length ? 2 : 0, commentsCount: row.sub.length ? 1 : 0, transcriptCount: row.sub.length },
    }
  }
}

export class FakeAnalyzer {
  constructor() { this.calls = [] }
  async classify({ title, existingSubjects, snapshot }) {
    this.calls.push(['classify', title])
    if (title.includes('纯音乐')) return { isCourse: false, subjectMode: 'none', subjectId: '', newSubjectName: '', keywords: [], reason: '纯音乐没有可整理的知识内容' }
    if (title.includes('Python')) {
      const old = existingSubjects.find((s) => s.name === 'Python 数据分析')
      return old
        ? { isCourse: true, subjectMode: 'existing', subjectId: old.id, newSubjectName: '', keywords: ['数据分析'], reason: '已有学科' }
        : { isCourse: true, subjectMode: 'new', subjectId: '', newSubjectName: 'Python 数据分析', keywords: ['数据分析', 'Python'], reason: '新学科' }
    }
    const old = existingSubjects.find((s) => s.name === '前端开发')
    return old
      ? { isCourse: true, subjectMode: 'existing', subjectId: old.id, newSubjectName: '', keywords: ['React Hooks'], reason: '已有学科' }
      : { isCourse: true, subjectMode: 'new', subjectId: '', newSubjectName: '前端开发', keywords: ['React Hooks', 'React'], reason: '新学科' }
  }
  async analyze({ evidence, snapshot, classification, coverage, video, onLive }) {
    this.calls.push(['analyze', snapshot.bvid, snapshot.cid])
    const t = evidence.find((e) => e.kind === 'transcript')
    const d = evidence.find((e) => e.kind === 'danmaku') || evidence.find((e) => e.kind === 'comment')
    if (onLive) {
      const videoId = video?.id || `${snapshot.bvid}:${snapshot.cid}`
      onLive({ type: 'part-start', videoId, index: 0, total: 1, startMs: 0, endMs: 60000 })
      onLive({ type: 'delta', videoId, index: 0, delta: '主题：实时草稿\n视频要点：- 先跟住讲解。' })
      onLive({ type: 'delta', videoId, index: 0, delta: '\n拓展讲解（非讲师原话）：\n把 Hook 想成“把状态装进组件自己的小盒子”：状态和修改它的逻辑待在一起，就能在别的组件里复用。' })
      onLive({ type: 'part-done', videoId, index: 0 })
      onLive({ type: 'finalizing', videoId, message: '正在修订终版' })
    }
    const focus = t?.id || evidence[0].id
    const f = evidence.find((e) => e.kind === 'frame')
    const points = [{ text: t ? t.text : '视频简介给出了本课的学习范围。', evidenceIds: [t?.id || evidence[0].id] }]
    if (f) points.push({ text: `画面显示：${f.text}`, evidenceIds: [f.id] })
    return {
      note: {
        summary: `${classification.subjectLabel} 课程：${snapshot.title}`,
        takeaways: ['理解本课的核心概念与适用条件', '能根据证据回到讲解片段复核'],
        keywords: ['React', 'Hooks'],
        sections: [{
          title: '核心知识',
          points,
          extensions: [{
            title: '把 Hook 想成状态的小盒子',
            body: t
              ? [
                  '结合视频里的 Hooks 要点，可以把 Hook 想成“把状态装进组件自己的小盒子”。',
                  '',
                  '### 为什么更容易复用',
                  '- 状态和修改它的逻辑待在同一个函数里。',
                  '- 多个组件各自调用 Hook，各自持有独立的状态。',
                  '',
                  '```js',
                  'const MemoChild = memo(Child)',
                  '```',
                  '',
                  '| 比较 | Object.is 结果 |',
                  '| --- | --- |',
                  '| 基本类型的值 | 相等 |',
                ].join('\n')
              : '结合简介给出的学习范围，可以把它想成一张先看目标、再决定路线的地图。',
            evidenceIds: f ? [focus, f.id] : [focus],
          }],
        }],
        pitfalls: [{ text: '不要脱离依赖数组讨论 effect 的重新执行。', evidenceIds: [t?.id || evidence[0].id] }],
        audienceInsights: d ? [{ text: '观众在追问 effect 清理函数与依赖数组的关系。', evidenceIds: [d.id] }] : [],
        reviewQuestions: [{ question: '依赖数组控制什么？', answer: '控制 effect 何时重新执行。' }],
      },
      coverage,
    }
  }
}

export async function makeService({ bili = new FakeBili(), analyzer = new FakeAnalyzer(), deliver = async () => ({ status: 'delivered', memory: { status: 'requested' } }), configExtra = {}, python = findPython(), frameCapture = null, visionEnabled = true, verifier = null, verificationEnabled = true, getVlmConfig = null, onVlmResult = null } = {}) {
  const base = tempRoot('service')
  const config = resolveConfig({ dataDir: join(base, 'data'), libraryDir: join(base, '课程库'), retryBaseMs: 1, ...configExtra })
  mkdirSync(config.dataDir, { recursive: true })
  const store = new TraceStore(join(config.dataDir, 'coursetrace.db'))
  const service = new CourseTraceService({ store, config, bili, analyzer, deliver, scriptPath, python, frameCapture, visionEnabled, verifier, verificationEnabled, getVlmConfig, onVlmResult })
  return { base, config, store, service, bili, analyzer, deliver }
}
