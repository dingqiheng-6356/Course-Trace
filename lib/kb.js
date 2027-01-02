import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { dirname } from 'node:path'
import { ensureDir, hms, sha1 } from './util.js'
import { evidenceLabel } from './evidence.js'

const SCHEMA_VERSION = 1
const MAX_QUERY_TOKENS = 20
const MIN_COVERAGE = 0.32
const MAX_RESULTS_DEFAULT = 8
const MAX_PER_NOTE_DEFAULT = 2
const MAX_CHUNK_TEXT = 3000

const KIND_LABELS = {
  summary: '本期摘要',
  takeaways: '速览要点',
  section: '知识要点',
  extension: 'AI 拓展讲解（非讲师原话）',
  pitfalls: '易错点',
  review: '复习题',
  audience: '观众讨论',
}

const SOURCE_TYPE_LABELS = {
  transcript: '课程讲解',
  frame: '画面文字',
  vlm: 'AI 画面解读',
  description: '视频简介',
  audience: '观众讨论',
  extension: 'AI 拓展（非讲师原话）',
  neither: '课程笔记',
}

// 查询里的疑问词、指代词本身不携带知识信息；去掉它们后中文问题也能按双字词检索。
const QUESTION_PATTERNS = [
  /我之前/g, /以前/g, /在哪(?:一)?节(?:课)?(?:里|中)?/g, /哪(?:一)?节(?:课)?(?:里|中)?/g, /哪里/g, /哪些/g,
  /哪个视频/g, /这些课(?:程)?(?:里|中)?/g, /课程(?:里|中)/g, /笔记(?:里|中)/g, /老师(?:是)?怎么(?:说|讲)的?/g,
  /怎么说的/g, /怎么讲/g, /是怎么(?:说|讲)的?/g, /为什么/g, /是什么/g, /什么是/g, /如何/g, /有哪些/g,
  /能不能/g, /有没有/g, /是不是/g, /请问/g, /帮我/g, /查一下/g, /找一下/g, /关于/g, /对于/g,
  /看过/g, /听到过?/g, /讲到过?/g, /说过/g, /提到过?/g, /视频(?:里|中)?/g, /一下/g,
  /什么时候|啥时候/g, /能(?:做|干)(?:什么|啥)?/g, /做?什么|干嘛|干啥/g, /有什么用(?:处)?/g,
  /老师/g, /讲师/g, /讲了?/g, /说了?/g,
  /在?哪(?:个|一|些|里|儿)?/g,
]

const STOP_TOKENS = new Set([
  '什么', '么样', '怎么', '怎样', '哪些', '哪个', '哪节', '哪里', '之前', '以前', '看过', '讲过', '说过',
  '提到', '这个', '那个', '这些', '那些', '我们', '你们', '他们', '可以', '一下', '关于', '对于', '问题',
  '内容', '知识', '课程', '笔记', '老师', '讲师', '视频', '时候', '有没', '没有', '是不', '不是', '如何',
  '为什', '什么', '请问', '帮我', '具体', '一般', '就是', '还是', '以及', '或者', '如果', '因为', '所以',
  'the', 'and', 'for', 'with', 'what', 'how', 'why', 'which', 'does', 'did', 'was', 'are', 'is', 'of', 'to', 'in', 'on',
])

const NOISE_CHARS = new Set('的了呢吗嘛吧啊呀哦哇么和与及或在是有我你他它这那个些里中上下对把被就也都还很更最不没要会能可于之其为'.split(''))
const PARTICLE_CHARS = new Set('的了呢吗嘛吧啊呀哦哇么'.split(''))

const SCHEMA = `
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS kb_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS kb_notes (
  video_id TEXT PRIMARY KEY,
  content_hash TEXT NOT NULL,
  subject_id TEXT,
  subject_name TEXT,
  indexed_at INTEGER NOT NULL,
  chunk_count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS kb_chunks (
  id TEXT PRIMARY KEY,
  video_id TEXT NOT NULL,
  chunk_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  section_index INTEGER,
  section_title TEXT,
  note_title TEXT NOT NULL,
  subject_name TEXT NOT NULL,
  text TEXT NOT NULL,
  search_text TEXT NOT NULL,
  compact_text TEXT NOT NULL,
  token_len INTEGER NOT NULL,
  evidence_ids TEXT NOT NULL DEFAULT '[]',
  sources TEXT NOT NULL DEFAULT '[]',
  source_types TEXT NOT NULL DEFAULT '[]',
  time_ms INTEGER,
  to_ms INTEGER,
  verification_status TEXT NOT NULL DEFAULT 'unverified',
  verification_label TEXT NOT NULL DEFAULT '尚未核验',
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_kb_chunks_video ON kb_chunks(video_id);
CREATE TABLE IF NOT EXISTS kb_postings (
  token TEXT NOT NULL,
  chunk_id TEXT NOT NULL,
  tf REAL NOT NULL,
  PRIMARY KEY (token, chunk_id)
);
CREATE INDEX IF NOT EXISTS idx_kb_postings_chunk ON kb_postings(chunk_id);
`

function clipText(value, max) {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim()
  return s.length > max ? s.slice(0, max) + '…' : s
}

function clipBlock(value, max) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n').replace(/\u0000/g, '')
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n')
    .trim().slice(0, max)
}

export function normalizeText(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()
}

/** 中文按双字词（bigram）切分，英文/数字按词切分，不依赖额外分词库。 */
export function tokenize(text) {
  const s = normalizeText(text)
  const out = new Map()
  const add = (token, weight = 1) => {
    if (!token) return
    out.set(token, (out.get(token) || 0) + weight)
  }
  for (const m of s.matchAll(/[a-z0-9_]+/g)) {
    const word = m[0].replace(/^_+|_+$/g, '')
    if (word.length < 2 || STOP_TOKENS.has(word)) continue
    add(word)
    if (word.length >= 4 && word.endsWith('s') && !word.endsWith('ss') && !STOP_TOKENS.has(word.slice(0, -1))) add(word.slice(0, -1))
  }
  for (const m of s.matchAll(/[\u3400-\u9fff]+/g)) {
    const run = m[0]
    if (run.length === 1) {
      if (!NOISE_CHARS.has(run)) add(run)
    } else {
      for (let i = 0; i < run.length - 1; i++) {
        const pair = run.slice(i, i + 2)
        if (STOP_TOKENS.has(pair)) continue
        if ([...pair].every((ch) => NOISE_CHARS.has(ch))) continue
        if (PARTICLE_CHARS.has(pair[0]) || PARTICLE_CHARS.has(pair[1])) continue
        add(pair)
      }
    }
  }
  return out
}

function compactText(text) {
  return normalizeText(text).replace(/[^\p{L}\p{N}]+/gu, '')
}

/** 去掉常见疑问/指代短语，保留可作为检索词的内容。 */
export function cleanQuery(question) {
  let s = String(question ?? '').trim()
  for (const pattern of QUESTION_PATTERNS) s = s.replace(pattern, ' ')
  s = s.replace(/[?？!！。，,、；;：:]{1,}/g, ' ').replace(/\s+/g, ' ').trim()
  return s
}

export function parseQuery(question, { history = [] } = {}) {
  const original = String(question ?? '').trim()
  let base = original
  // 连续追问里的“它/这个/那节课”需要结合上一轮问题补全检索词；只影响检索，不改变回答证据边界。
  const last = Array.isArray(history) && history.length ? history[history.length - 1] : null
  const followUp = last && (original.length <= 10 || /它|这个|那个|这节|那节|上面|刚才|还有|呢|继续/.test(original))
  if (followUp && last.question) base = `${last.question} ${original}`

  let cleaned = cleanQuery(base)
  if (cleaned.length < 2) cleaned = cleanQuery(original)
  let tokens = tokenize(cleaned)
  if (!tokens.size) tokens = tokenize(original)
  const weigh = ([token, count]) => {
    const noise = [...token].some((ch) => NOISE_CHARS.has(ch))
    return [token, Math.min(count, 3) * (noise ? 0.2 : 1)]
  }
  const entries = [...tokens.entries()]
    .filter(([token]) => !STOP_TOKENS.has(token))
    .slice(0, MAX_QUERY_TOKENS)
    .map(weigh)
  const queryTokens = new Map(entries.length ? entries : [...tokens.entries()].slice(0, MAX_QUERY_TOKENS).map(weigh))
  return {
    original,
    cleaned: cleaned || original,
    phrase: compactText(cleaned || original),
    tokens: queryTokens,
    preferSpoken: /老师|讲师|视频里|视频中|怎么讲|怎么说的/.test(original),
  }
}

function tokenDocument(text, weight = 1) {
  const tokens = tokenize(text)
  const out = new Map()
  let length = 0
  for (const [token, tf] of tokens) {
    out.set(token, tf * weight)
    length += tf * weight
  }
  return { tokens: out, length }
}

function noteTimeRange(evidenceIds, evidenceMap) {
  const times = []
  const tos = []
  for (const id of evidenceIds) {
    const e = evidenceMap.get(id)
    if (!e) continue
    if (Number.isFinite(Number(e.timeMs))) times.push(Number(e.timeMs))
    if (Number.isFinite(Number(e.toMs)) && Number(e.toMs) > 0) tos.push(Number(e.toMs))
  }
  const timeMs = times.length ? Math.min(...times) : null
  const toMs = tos.length ? Math.max(...tos) : (timeMs != null ? timeMs : null)
  return { timeMs, toMs }
}

function sourceSummary(e) {
  return {
    id: e.id,
    kind: e.kind,
    label: evidenceLabel(e),
    timeMs: Number.isFinite(Number(e.timeMs)) ? Number(e.timeMs) : null,
    excerpt: clipText(e.text, 160),
  }
}

function claimStatusLabel(status) {
  if (status === 'verified') return '证据已核验'
  if (status === 'partial') return '部分支持'
  if (status === 'unsupported') return '证据不足'
  return '尚未核验'
}

function claimMatches(c, kind, sectionIndex) {
  if (!c) return false
  if (kind === 'section') return c.kind === 'point' && c.sectionIndex === sectionIndex
  if (kind === 'extension') return c.kind === 'extension' && c.sectionIndex === sectionIndex
  if (kind === 'summary') return c.kind === 'summary'
  if (kind === 'takeaways') return c.kind === 'takeaway'
  if (kind === 'pitfalls') return c.kind === 'pitfall'
  if (kind === 'review') return c.kind === 'review-answer'
  if (kind === 'audience') return c.kind === 'audience'
  return false
}

export function chunkVerification(note, kind, sectionIndex = null) {
  const v = note?.verification
  if (!v || !v.status || !['verified', 'revised', 'needs_review'].includes(v.status)) {
    return { status: 'unverified', label: claimStatusLabel('unverified') }
  }
  if (v.status === 'verified') return { status: 'verified', label: '证据已核验' }
  if (v.status === 'revised') return { status: 'verified', label: '证据已核验（有修订）' }
  const all = Array.isArray(v.claims) ? v.claims : []
  let relevant = all.filter((c) => !c.removed && claimMatches(c, kind, sectionIndex))
  if (!relevant.length) relevant = all.filter((c) => claimMatches(c, kind, sectionIndex))
  if (!relevant.length) return { status: 'unverified', label: claimStatusLabel('unverified') }
  if (relevant.some((c) => c.status === 'unverified')) return { status: 'unverified', label: claimStatusLabel('unverified') }
  if (relevant.some((c) => c.status === 'unsupported' || c.status === 'contradicted')) return { status: 'unsupported', label: claimStatusLabel('unsupported') }
  if (relevant.some((c) => c.status === 'partial')) return { status: 'partial', label: claimStatusLabel('partial') }
  return { status: 'verified', label: '证据已核验' }
}

function collectClaimEvidence(note, kind) {
  const claims = Array.isArray(note?.verification?.claims) ? note.verification.claims : []
  const ids = new Set()
  for (const c of claims) {
    if (!claimMatches(c, kind, null) && !claimMatches(c, kind, c.sectionIndex)) continue
    for (const id of c.evidenceIds || []) ids.add(id)
  }
  return [...ids]
}

function buildNoteChunks({ video, subjectName, note, evidence }) {
  const evidenceMap = new Map((evidence || []).map((e) => [e.id, e]))
  const lessonTitle = [video.title, video.part].filter(Boolean).join(' · ') || video.title || '未命名课程'
  const chunks = []
  const addChunk = ({ key, kind, sectionIndex = null, sectionTitle = '', title, text, searchExtra = [], evidenceIds = [] }) => {
    const body = clipBlock(text, MAX_CHUNK_TEXT)
    if (!body) return
    const validEvidenceIds = [...new Set(evidenceIds.filter((id) => evidenceMap.has(id)))]
    const sources = validEvidenceIds.map((id) => sourceSummary(evidenceMap.get(id)))
    const sourceTypes = []
    const addType = (type) => { if (type && !sourceTypes.includes(type)) sourceTypes.push(type) }
    if (kind === 'extension') addType('extension')
    if (kind === 'audience') addType('audience')
    for (const src of sources) {
      if (src.kind === 'transcript') addType('transcript')
      else if (src.kind === 'frame') addType('frame')
      else if (src.kind === 'vlm') addType('vlm')
      else if (src.kind === 'description') addType('description')
      else if (src.kind === 'danmaku' || src.kind === 'comment') addType('audience')
    }
    if (!sourceTypes.length) addType('neither')
    const { timeMs, toMs } = noteTimeRange(validEvidenceIds, evidenceMap)
    const verification = chunkVerification(note, kind, sectionIndex)
    const id = sha1(`${video.id}|${key}`)
    const searchHead = [lessonTitle, subjectName, sectionTitle, title, ...searchExtra, ...(note.keywords || []), ...(video.tags || [])].filter(Boolean).join(' ')
    const searchText = normalizeText(`${searchHead} ${body}`)
    chunks.push({
      id,
      videoId: video.id,
      chunkKey: key,
      kind,
      sectionIndex,
      sectionTitle: sectionTitle || title,
      noteTitle: lessonTitle,
      subjectName: subjectName || '未分类',
      text: body,
      searchText,
      compactText: compactText(searchText),
      evidenceIds: validEvidenceIds,
      sources,
      sourceTypes,
      timeMs,
      toMs,
      verificationStatus: verification.status,
      verificationLabel: verification.label,
    })
  }

  if (note.summary) {
    addChunk({
      key: 'summary', kind: 'summary', title: '本期摘要',
      text: `本期摘要：${note.summary}`,
      searchExtra: note.keywords || [],
      evidenceIds: collectClaimEvidence(note, 'summary'),
    })
  }
  if ((note.takeaways || []).length) {
    addChunk({
      key: 'takeaways', kind: 'takeaways', title: '学完应当带走',
      text: '学完应当带走：\n' + note.takeaways.map((x) => `- ${x}`).join('\n'),
      evidenceIds: collectClaimEvidence(note, 'takeaways'),
    })
  }
  ;(note.sections || []).forEach((section, sectionIndex) => {
    const sectionTitle = section.title || `主题 ${sectionIndex + 1}`
    // 每个要点单独成块并只携带自己的证据，避免把同一段落里的 VLM 解读和讲师讲解混在一起。
    ;(section.points || []).forEach((point, pointIndex) => {
      const text = `${sectionTitle}：${point.text}${point.aside ? `（补充：${point.aside}）` : ''}`
      addChunk({
        key: `point:${sectionIndex}:${pointIndex}`, kind: 'section', sectionIndex,
        sectionTitle, title: sectionTitle, text,
        evidenceIds: point.evidenceIds || [],
      })
    })
    ;(section.extensions || []).forEach((extension, extensionIndex) => {
      const body = extension.body || [
        extension.text || '',
        ...(extension.advantages || []).map((x) => `- ${x}`),
        ...(extension.howTo || []).map((x) => `- ${x}`),
        extension.example ? `例子：${extension.example}` : '',
      ].filter(Boolean).join('\n')
      addChunk({
        key: `extension:${sectionIndex}:${extensionIndex}`, kind: 'extension', sectionIndex,
        sectionTitle: section.title || `主题 ${sectionIndex + 1}`,
        title: extension.title || `${section.title || `主题 ${sectionIndex + 1}`} · 拓展讲解`,
        text: `【AI 拓展讲解，非讲师原话】${extension.title ? extension.title + '\n' : ''}${body}`,
        evidenceIds: extension.evidenceIds || [],
      })
    })
  })
  if ((note.pitfalls || []).length) {
    addChunk({
      key: 'pitfalls', kind: 'pitfalls', title: '易错点',
      text: '易错点：\n' + note.pitfalls.map((x) => `- ${x.text}`).join('\n'),
      evidenceIds: note.pitfalls.flatMap((x) => x.evidenceIds || []),
    })
  }
  if ((note.audienceInsights || []).length) {
    addChunk({
      key: 'audience', kind: 'audience', title: '观众讨论',
      text: '观众讨论（仅代表观众关注点，不是课程事实）：\n' + note.audienceInsights.map((x) => `- ${x.text}`).join('\n'),
      evidenceIds: note.audienceInsights.flatMap((x) => x.evidenceIds || []),
    })
  }
  if ((note.reviewQuestions || []).length) {
    addChunk({
      key: 'review', kind: 'review', title: '复习题',
      text: '复习题：\n' + note.reviewQuestions.map((q, i) => `${i + 1}. ${q.question}\n答案：${q.answer}`).join('\n'),
      evidenceIds: collectClaimEvidence(note, 'review'),
    })
  }
  return chunks
}

function rowToChunk(row) {
  const parse = (v, fallback) => { try { return JSON.parse(v) } catch { return fallback } }
  return {
    id: row.id,
    videoId: row.video_id,
    chunkKey: row.chunk_key,
    kind: row.kind,
    kindLabel: KIND_LABELS[row.kind] || '课程笔记',
    sectionIndex: row.section_index,
    sectionTitle: row.section_title || '',
    title: row.note_title || '',
    subject: row.subject_name || '未分类',
    text: row.text,
    searchText: row.search_text,
    evidenceIds: parse(row.evidence_ids, []),
    sources: parse(row.sources, []),
    sourceTypes: parse(row.source_types, []),
    sourceLabels: parse(row.source_types, []).map((t) => SOURCE_TYPE_LABELS[t] || t),
    timeMs: row.time_ms,
    toMs: row.to_ms,
    verificationStatus: row.verification_status,
    verificationLabel: row.verification_label,
    updatedAt: row.updated_at,
  }
}

export class KbIndex {
  constructor(file) {
    ensureDir(dirname(file))
    this.file = file
    this.db = new DatabaseSync(file)
    this.db.exec(SCHEMA)
    this.db.prepare('INSERT INTO kb_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('schema_version', String(SCHEMA_VERSION))
  }

  close() {
    try { this.db.close() } catch { /* already closed */ }
  }

  _statements() {
    return {
      getNote: this.db.prepare('SELECT content_hash FROM kb_notes WHERE video_id = ?'),
      deletePostings: this.db.prepare('DELETE FROM kb_postings WHERE chunk_id IN (SELECT id FROM kb_chunks WHERE video_id = ?)'),
      deleteChunks: this.db.prepare('DELETE FROM kb_chunks WHERE video_id = ?'),
      deleteNote: this.db.prepare('DELETE FROM kb_notes WHERE video_id = ?'),
      insertNote: this.db.prepare('INSERT INTO kb_notes(video_id, content_hash, subject_id, subject_name, indexed_at, chunk_count) VALUES (?, ?, ?, ?, ?, ?)'),
      insertChunk: this.db.prepare(`INSERT INTO kb_chunks
        (id, video_id, chunk_key, kind, section_index, section_title, note_title, subject_name, text, search_text, compact_text, token_len, evidence_ids, sources, source_types, time_ms, to_ms, verification_status, verification_label, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      insertPosting: this.db.prepare('INSERT INTO kb_postings(token, chunk_id, tf) VALUES (?, ?, ?) ON CONFLICT(token, chunk_id) DO UPDATE SET tf = excluded.tf'),
    }
  }

  _writeNote(stmts, { video, subjectName, note, evidence, hash, nowMs }) {
    const chunks = buildNoteChunks({ video, subjectName, note, evidence })
    stmts.deletePostings.run(video.id)
    stmts.deleteChunks.run(video.id)
    stmts.deleteNote.run(video.id)
    stmts.insertNote.run(video.id, hash, video.subjectId || null, subjectName || '未分类', nowMs, chunks.length)
    const noteTokens = tokenDocument([video.title, video.part, ...(note.keywords || []), note.summary].filter(Boolean).join(' '), 2.4)
    const notePostings = new Map()
    for (const [token, tf] of noteTokens.tokens) notePostings.set(token, tf)
    for (const chunk of chunks) {
      const doc = tokenDocument(chunk.searchText, 1)
      // 标题/学科/段落名重复加权，让“概念/标题”匹配优先于只在正文顺带出现的词。
      const head = tokenDocument([chunk.noteTitle, chunk.subjectName, chunk.sectionTitle, chunk.kind === 'summary' ? '摘要' : ''].filter(Boolean).join(' '), 1.8)
      const merged = new Map(doc.tokens)
      for (const [token, tf] of head.tokens) merged.set(token, (merged.get(token) || 0) + tf)
      let tokenLen = 0
      for (const tf of merged.values()) tokenLen += tf
      stmts.insertChunk.run(
        chunk.id, chunk.videoId, chunk.chunkKey, chunk.kind, chunk.sectionIndex, chunk.sectionTitle, chunk.noteTitle,
        chunk.subjectName, chunk.text, chunk.searchText, chunk.compactText, tokenLen,
        JSON.stringify(chunk.evidenceIds), JSON.stringify(chunk.sources), JSON.stringify(chunk.sourceTypes),
        chunk.timeMs, chunk.toMs, chunk.verificationStatus, chunk.verificationLabel, video.updatedAt || nowMs,
      )
      for (const [token, tf] of merged) stmts.insertPosting.run(token, chunk.id, tf)
    }
    return chunks.length
  }

  /** 增量同步：新增/重新整理/删除笔记后，索引与 notes 表保持一致。 */
  sync(store) {
    const rows = store.db.prepare(`
      SELECT n.video_id, n.subject_id, n.note, n.evidence, n.updated_at, v.title, v.part, v.page, v.url, v.bvid, v.cid, v.created_at, v.updated_at AS video_updated_at, s.name AS subject_name, v.metadata
      FROM notes n JOIN videos v ON v.id = n.video_id LEFT JOIN subjects s ON s.id = n.subject_id
      ORDER BY n.updated_at
    `).all()
    const current = new Map()
    for (const row of rows) {
      let note = {}
      let evidence = []
      let metadata = {}
      try { note = JSON.parse(row.note || '{}') || {} } catch { note = {} }
      try { evidence = JSON.parse(row.evidence || '[]') || [] } catch { evidence = [] }
      try { metadata = JSON.parse(row.metadata || '{}') || {} } catch { metadata = {} }
      const hash = createHash('sha256').update(JSON.stringify([row.subject_name, row.title, row.part, row.note, row.evidence])).digest('hex').slice(0, 32)
      current.set(row.video_id, {
        row, note, evidence, hash,
        video: {
          id: row.video_id, title: row.title, part: row.part, page: row.page, url: row.url, bvid: row.bvid, cid: row.cid,
          subjectId: row.subject_id, tags: Array.isArray(metadata.tags) ? metadata.tags.slice(0, 20) : [], updatedAt: row.video_updated_at || row.created_at,
        },
        subjectName: row.subject_name || '未分类',
      })
    }
    const existing = new Map(this.db.prepare('SELECT video_id, content_hash FROM kb_notes').all().map((r) => [r.video_id, r.content_hash]))
    let added = 0
    let updated = 0
    let removed = 0
    let skipped = 0
    const nowMs = Date.now()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const stmts = this._statements()
      for (const [videoId, entry] of current) {
        const prev = existing.get(videoId)
        if (prev === entry.hash) { skipped += 1; continue }
        this._writeNote(stmts, {
          video: entry.video, subjectName: entry.subjectName, note: entry.note, evidence: entry.evidence, hash: entry.hash, nowMs,
        })
        if (prev === undefined) added += 1
        else updated += 1
      }
      for (const videoId of existing.keys()) {
        if (current.has(videoId)) continue
        stmts.deletePostings.run(videoId)
        stmts.deleteChunks.run(videoId)
        stmts.deleteNote.run(videoId)
        removed += 1
      }
      this.db.prepare('INSERT INTO kb_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('last_sync_at', String(nowMs))
      this.db.exec('COMMIT')
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch { /* ignore */ }
      throw error
    }
    const stats = this.stats()
    return { ...stats, added, updated, removed, unchanged: skipped, syncedAt: nowMs }
  }

  rebuild(store) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.exec('DELETE FROM kb_postings; DELETE FROM kb_chunks; DELETE FROM kb_notes;')
      this.db.exec('COMMIT')
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch { /* ignore */ }
      throw error
    }
    return this.sync(store)
  }

  removeNote(videoId) {
    const stmts = this._statements()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      stmts.deletePostings.run(videoId)
      stmts.deleteChunks.run(videoId)
      stmts.deleteNote.run(videoId)
      this.db.exec('COMMIT')
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch { /* ignore */ }
      throw error
    }
  }

  stats() {
    const one = (sql) => Number(this.db.prepare(sql).get()?.n || 0)
    const lastSync = this.db.prepare("SELECT value FROM kb_meta WHERE key = 'last_sync_at'").get()?.value
    return {
      notes: one('SELECT COUNT(*) AS n FROM kb_notes'),
      chunks: one('SELECT COUNT(*) AS n FROM kb_chunks'),
      postings: one('SELECT COUNT(*) AS n FROM kb_postings'),
      indexedAt: lastSync ? Number(lastSync) : null,
    }
  }

  search(question, { history = [], limit = MAX_RESULTS_DEFAULT, maxPerNote = MAX_PER_NOTE_DEFAULT } = {}) {
    const parsed = parseQuery(question, { history })
    const entries = [...parsed.tokens.entries()]
    const base = { query: parsed, results: [], related: [] }
    if (!entries.length) return base
    const totalChunks = Number(this.db.prepare('SELECT COUNT(*) AS n FROM kb_chunks').get().n)
    if (!totalChunks) return base
    const avgLen = Number(this.db.prepare('SELECT AVG(token_len) AS a FROM kb_chunks').get().a) || 1
    const totalWeight = entries.reduce((sum, [, w]) => sum + w, 0) || 1
    const postStmt = this.db.prepare('SELECT chunk_id, tf FROM kb_postings WHERE token = ?')
    const dfStmt = this.db.prepare('SELECT COUNT(*) AS n FROM kb_postings WHERE token = ?')
    const k1 = 1.2
    const b = 0.72
    const matched = new Map()
    let idfSum = 0
    for (const [token, qWeight] of entries) {
      const df = Number(dfStmt.get(token)?.n || 0)
      if (!df) continue
      const idf = Math.max(0.05, Math.log(1 + (totalChunks - df + 0.5) / (df + 0.5)))
      idfSum += idf * qWeight
      for (const row of postStmt.all(token)) {
        const tf = Number(row.tf) || 0
        if (!matched.has(row.chunk_id)) matched.set(row.chunk_id, [])
        matched.get(row.chunk_id).push([token, qWeight, tf, idf])
      }
    }
    if (!matched.size) return base
    const rowStmt = this.db.prepare('SELECT * FROM kb_chunks WHERE id = ?')
    const candidates = []
    for (const chunkId of matched.keys()) {
      const row = rowStmt.get(chunkId)
      if (!row) continue
      const chunk = rowToChunk(row)
      const dl = Number(row.token_len) || 1
      const hits = matched.get(chunkId) || []
      let score = 0
      let matchedWeight = 0
      for (const [token, qWeight, tf, idf] of hits) {
        const norm = (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * dl / avgLen))
        score += idf * qWeight * norm
        matchedWeight += qWeight
        void token
      }
      const coverage = matchedWeight / totalWeight
      if (parsed.phrase.length >= 2 && chunk.text && compactText(chunk.text).includes(parsed.phrase)) {
        score += Math.max(0.8, idfSum * 0.45)
      }
      if (parsed.preferSpoken) {
        if (chunk.sourceTypes.includes('transcript')) score *= 1.15
        else if (chunk.sourceTypes.includes('frame')) score *= 1.06
      }
      // 相关度要兼顾证据可核验状态：已核验略优先，但不会压过明显更相关的内容。
      if (chunk.verificationStatus === 'verified') score *= 1.06
      else if (chunk.verificationStatus === 'unverified') score *= 0.95
      else if (chunk.verificationStatus === 'unsupported') score *= 0.9
      candidates.push({ chunk, score, coverage, matchedTokens: hits.map((h) => h[0]) })
    }
    candidates.sort((a, b2) => b2.score - a.score || Number(b2.chunk.updatedAt || 0) - Number(a.chunk.updatedAt || 0))
    const results = []
    const perNote = new Map()
    const seenTexts = new Set()
    const accepted = new Set()
    const consider = (cand, cap) => {
      if (results.length >= limit) return
      if (accepted.has(cand)) return
      if (cand.coverage < MIN_COVERAGE) return
      const noteId = cand.chunk.videoId
      if ((perNote.get(noteId) || 0) >= cap) return
      const sig = compactText(cand.chunk.text).slice(0, 180)
      if (sig && seenTexts.has(`${noteId}|${sig}`)) return
      results.push(cand)
      accepted.add(cand)
      perNote.set(noteId, (perNote.get(noteId) || 0) + 1)
      if (sig) seenTexts.add(`${noteId}|${sig}`)
    }
    // 先保证不同笔记各有一个代表片段，再补同一篇笔记的其他相关段落，避免单一笔记占满上下文。
    for (const cand of candidates) consider(cand, 1)
    for (const cand of candidates) consider(cand, maxPerNote)
    if (!results.length) {
      const related = []
      const seenNotes = new Set()
      for (const cand of candidates.slice(0, 40)) {
        if (seenNotes.has(cand.chunk.videoId)) continue
        seenNotes.add(cand.chunk.videoId)
        related.push({
          videoId: cand.chunk.videoId, subject: cand.chunk.subject, title: cand.chunk.title,
          sectionIndex: cand.chunk.sectionIndex, sectionTitle: cand.chunk.sectionTitle,
          snippet: clipText(cand.chunk.text, 140), score: Number(cand.score.toFixed(3)),
        })
        if (related.length >= 3) break
      }
      return { ...base, related }
    }
    return {
      query: parsed,
      results: results.map((cand) => ({
        ...cand.chunk,
        score: Number(cand.score.toFixed(4)),
        relevance: Number(cand.coverage.toFixed(3)),
        matchedTokens: cand.matchedTokens.slice(0, 8),
        snippet: clipText(cand.chunk.text, 220),
        timeLabel: cand.chunk.timeMs != null ? hms(cand.chunk.timeMs) : '',
      })),
      related: [],
    }
  }
}

export { KIND_LABELS, SOURCE_TYPE_LABELS, clipText as clipKbText }
