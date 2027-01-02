import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { dirname } from 'node:path'
import { ensureDir, sha1, hms } from './util.js'
import { normalizeText, tokenize } from './kb.js'

export const RELATION_TYPES = {
  prerequisite: { label: '先修', directed: true, sentence: (a, b) => `${a} 是 ${b} 的先修（先学 ${a}，再学 ${b}）` },
  part_of: { label: '组成部分', directed: true, sentence: (a, b) => `${a} 是 ${b} 的组成部分` },
  related: { label: '相关', directed: false, sentence: (a, b) => `${a} 与 ${b} 相关` },
  contrast: { label: '易混淆/对比', directed: false, sentence: (a, b) => `${a} 与 ${b} 容易混淆，需要对比区分` },
}

export const CONFIDENCE_RANK = { low: 1, medium: 2, high: 3 }
const ORIGIN_RANK = { inferred: 0, explicit: 1 }
const GENERIC_NAMES = new Set(['概念', '知识点', '总结', '课程', '笔记', '内容', '知识', '问题', '方法', '主题', '摘要', '要点', '例子', '拓展', '练习', '复习'])

export function cleanConceptName(value) {
  let s = String(value ?? '').replace(/\s+/g, ' ').trim()
  s = s.replace(/^#+\s*/, '').replace(/^[0-9一二三四五六七八九十]+[.、)）:：]\s*/, '')
  s = s.replace(/^[*_`"“”'‘’]+|[*_`"“”'‘’]+$/g, '').trim()
  return s.slice(0, 40)
}

export function conceptKey(value) {
  return normalizeText(cleanConceptName(value)).replace(/[\s\-_/\\:：,，.。()（）[\]【】·•]+/g, '')
}

export function isValidConceptName(value) {
  const name = cleanConceptName(value)
  if (name.length < 2 || name.length > 40) return false
  if (GENERIC_NAMES.has(name)) return false
  if (!/[\p{L}\p{N}]/u.test(name)) return false
  return true
}

export function cleanAlias(value, canonical = '') {
  const alias = cleanConceptName(value)
  if (!isValidConceptName(alias)) return ''
  if (canonical && conceptKey(alias) === conceptKey(canonical)) return ''
  return alias
}

function definitionSimilarity(a, b) {
  const ta = tokenize(a)
  const tb = tokenize(b)
  if (!ta.size || !tb.size) return 0
  let common = 0
  for (const token of ta.keys()) if (tb.has(token)) common += 1
  return common / (ta.size + tb.size - common)
}

export function definitionCompatible({ existingDefinition = '', incomingDefinition = '', existingSubjects = [], incomingSubject = '' }) {
  const a = String(existingDefinition || '').trim()
  const b = String(incomingDefinition || '').trim()
  if (!a || !b) return true
  if (existingSubjects.map((s) => normalizeText(s)).includes(normalizeText(incomingSubject))) return true
  if (a.length < 6 || b.length < 6) return true
  return definitionSimilarity(a, b) >= 0.12
}

function aggregateVerification(statuses) {
  const list = [...new Set((statuses || []).filter(Boolean))]
  if (!list.length) return { status: 'unverified', label: '尚未核验' }
  if (list.includes('unsupported')) return { status: 'unsupported', label: '证据不足' }
  if (list.includes('unverified')) return { status: 'unverified', label: '尚未核验' }
  if (list.includes('partial')) return { status: 'partial', label: '部分支持' }
  return { status: 'verified', label: '证据已核验' }
}

function parseJson(value, fallback) {
  try { return JSON.parse(value) } catch { return fallback }
}

function clip(value, max) {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim()
  return s.length > max ? s.slice(0, max) + '…' : s
}

const SCHEMA = `
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS graph_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS graph_notes (
  video_id TEXT PRIMARY KEY,
  content_hash TEXT NOT NULL,
  subject_id TEXT,
  subject_name TEXT,
  lesson_title TEXT,
  updated_at INTEGER NOT NULL,
  processed_at INTEGER NOT NULL,
  concept_count INTEGER NOT NULL DEFAULT 0,
  relation_count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY,
  merge_base TEXT NOT NULL,
  name TEXT NOT NULL,
  aliases TEXT NOT NULL DEFAULT '[]',
  definition TEXT NOT NULL DEFAULT '',
  subjects TEXT NOT NULL DEFAULT '[]',
  verification_status TEXT NOT NULL DEFAULT 'unverified',
  verification_label TEXT NOT NULL DEFAULT '尚未核验',
  first_video_id TEXT,
  first_subject TEXT,
  first_lesson_title TEXT,
  first_section_index INTEGER,
  first_section_title TEXT,
  first_time_ms INTEGER,
  first_created_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS node_keys (
  key TEXT NOT NULL,
  node_id TEXT NOT NULL,
  PRIMARY KEY (key, node_id)
);
CREATE INDEX IF NOT EXISTS idx_node_keys_node ON node_keys(node_id);
CREATE TABLE IF NOT EXISTS node_sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id TEXT NOT NULL,
  video_id TEXT NOT NULL,
  subject_name TEXT NOT NULL,
  lesson_title TEXT NOT NULL,
  section_index INTEGER,
  section_title TEXT NOT NULL DEFAULT '',
  evidence_ids TEXT NOT NULL DEFAULT '[]',
  time_ms INTEGER,
  to_ms INTEGER,
  quote TEXT NOT NULL DEFAULT '',
  verification_status TEXT NOT NULL DEFAULT 'unverified',
  verification_label TEXT NOT NULL DEFAULT '尚未核验',
  video_created_at INTEGER,
  UNIQUE(node_id, video_id, section_index)
);
CREATE INDEX IF NOT EXISTS idx_node_sources_video ON node_sources(video_id);
CREATE TABLE IF NOT EXISTS edges (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  from_node_id TEXT NOT NULL,
  to_node_id TEXT NOT NULL,
  from_name TEXT NOT NULL,
  to_name TEXT NOT NULL,
  type TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  origin TEXT NOT NULL DEFAULT 'inferred',
  confidence TEXT NOT NULL DEFAULT 'low',
  source_video_id TEXT NOT NULL,
  subject_name TEXT NOT NULL,
  lesson_title TEXT NOT NULL,
  section_index INTEGER,
  section_title TEXT NOT NULL DEFAULT '',
  evidence_ids TEXT NOT NULL DEFAULT '[]',
  time_ms INTEGER,
  to_ms INTEGER,
  quote TEXT NOT NULL DEFAULT '',
  verification_status TEXT NOT NULL DEFAULT 'unverified',
  verification_label TEXT NOT NULL DEFAULT '尚未核验',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_edges_from ON edges(from_node_id);
CREATE INDEX IF NOT EXISTS idx_edges_to ON edges(to_node_id);
CREATE INDEX IF NOT EXISTS idx_edges_video ON edges(source_video_id);
CREATE TABLE IF NOT EXISTS graph_ignored (
  kind TEXT NOT NULL,
  key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (kind, key)
);
`

export function noteContentHash({ subjectName, video, note, evidence }) {
  return createHash('sha256')
    .update(JSON.stringify([subjectName, video?.title, video?.part, note, evidence]))
    .digest('hex').slice(0, 32)
}

export class KnowledgeGraph {
  constructor(file) {
    ensureDir(dirname(file))
    this.file = file
    this.db = new DatabaseSync(file)
    this.db.exec(SCHEMA)
  }

  close() {
    try { this.db.close() } catch { /* already closed */ }
  }

  meta(key, value) {
    if (value === undefined) return this.db.prepare('SELECT value FROM graph_meta WHERE key = ?').get(key)?.value
    this.db.prepare('INSERT INTO graph_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value))
    return value
  }

  _loadNotes(store) {
    const rows = store.db.prepare(`
      SELECT n.video_id, n.subject_id, n.note, n.evidence, n.updated_at, v.id AS vid, v.title, v.part, v.created_at, v.metadata, s.name AS subject_name
      FROM notes n JOIN videos v ON v.id = n.video_id LEFT JOIN subjects s ON s.id = n.subject_id
      ORDER BY v.created_at, n.video_id
    `).all()
    return rows.map((row) => {
      let note = {}
      let evidence = []
      let metadata = {}
      try { note = JSON.parse(row.note || '{}') || {} } catch { note = {} }
      try { evidence = JSON.parse(row.evidence || '[]') || [] } catch { evidence = [] }
      try { metadata = JSON.parse(row.metadata || '{}') || {} } catch { metadata = {} }
      const video = {
        id: row.video_id, title: row.title || '未命名课程', part: row.part || '', createdAt: row.created_at,
        tags: Array.isArray(metadata.tags) ? metadata.tags : [],
      }
      const subjectName = row.subject_name || '未分类'
      return {
        videoId: row.video_id, subjectId: row.subject_id, subjectName, video, note, evidence,
        updatedAt: row.updated_at, lessonTitle: [video.title, video.part].filter(Boolean).join(' · '),
        hash: noteContentHash({ subjectName, video, note, evidence }),
      }
    })
  }

  planNotes(store) {
    const notes = this._loadNotes(store)
    const processed = new Map(this.db.prepare('SELECT video_id, content_hash FROM graph_notes').all().map((r) => [r.video_id, r.content_hash]))
    const current = new Set(notes.map((n) => n.videoId))
    const changed = []
    const added = []
    let unchanged = 0
    for (const entry of notes) {
      const prev = processed.get(entry.videoId)
      if (prev === undefined) added.push(entry)
      else if (prev !== entry.hash) changed.push(entry)
      else unchanged += 1
    }
    const deleted = [...processed.keys()].filter((id) => !current.has(id))
    return { notes, added, changed, deleted, unchanged }
  }

  stats() {
    const one = (sql) => Number(this.db.prepare(sql).get()?.n || 0)
    const ignored = one("SELECT COUNT(*) AS n FROM graph_ignored WHERE kind = 'edge'")
    return {
      nodes: one('SELECT COUNT(*) AS n FROM nodes'),
      edges: one("SELECT COUNT(*) AS n FROM edges WHERE key NOT IN (SELECT key FROM graph_ignored WHERE kind = 'edge')"),
      allEdges: one('SELECT COUNT(*) AS n FROM edges'),
      ignoredEdges: ignored,
      sources: one('SELECT COUNT(*) AS n FROM node_sources'),
      processedNotes: one('SELECT COUNT(*) AS n FROM graph_notes'),
      builtAt: Number(this.meta('built_at') || 0) || null,
      lastError: this.meta('last_error') || '',
      lastErrorAt: Number(this.meta('last_error_at') || 0) || null,
      mergeCandidates: this.mergeCandidates().length,
    }
  }

  recordError(message) {
    this.meta('last_error', clip(message, 300))
    this.meta('last_error_at', Date.now())
  }

  _begin() { this.db.exec('BEGIN IMMEDIATE') }
  _commit() { this.db.exec('COMMIT') }
  _rollback() { try { this.db.exec('ROLLBACK') } catch { /* ignore */ } }

  removeNote(videoId) {
    this._begin()
    try {
      this._removeNoteInternal(videoId)
      this._cleanupOrphans()
      this._commit()
    } catch (error) {
      this._rollback()
      throw error
    }
  }

  _removeNoteInternal(videoId) {
    this.db.prepare('DELETE FROM edges WHERE source_video_id = ?').run(videoId)
    const nodeIds = this.db.prepare('SELECT DISTINCT node_id FROM node_sources WHERE video_id = ?').all(videoId).map((r) => r.node_id)
    this.db.prepare('DELETE FROM node_sources WHERE video_id = ?').run(videoId)
    this.db.prepare('DELETE FROM graph_notes WHERE video_id = ?').run(videoId)
    for (const nodeId of nodeIds) this._recomputeNode(nodeId)
  }

  _cleanupOrphans() {
    const emptyNodes = this.db.prepare('SELECT id FROM nodes WHERE id NOT IN (SELECT DISTINCT node_id FROM node_sources)').all().map((r) => r.id)
    for (const id of emptyNodes) {
      this.db.prepare('DELETE FROM node_keys WHERE node_id = ?').run(id)
      this.db.prepare('DELETE FROM nodes WHERE id = ?').run(id)
    }
    this.db.prepare('DELETE FROM node_keys WHERE node_id NOT IN (SELECT id FROM nodes)').run()
    this.db.prepare('DELETE FROM edges WHERE from_node_id NOT IN (SELECT id FROM nodes) OR to_node_id NOT IN (SELECT id FROM nodes)').run()
  }

  _recomputeNode(nodeId) {
    const node = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(nodeId)
    if (!node) return
    const sources = this.db.prepare('SELECT * FROM node_sources WHERE node_id = ? ORDER BY video_created_at, video_id, section_index').all(nodeId)
    if (!sources.length) {
      this.db.prepare('DELETE FROM nodes WHERE id = ?').run(nodeId)
      this.db.prepare('DELETE FROM node_keys WHERE node_id = ?').run(nodeId)
      return
    }
    const subjects = [...new Set(sources.map((s) => s.subject_name).filter(Boolean))]
    const status = aggregateVerification(sources.map((s) => s.verification_status))
    const first = sources[0]
    this.db.prepare(`UPDATE nodes SET subjects = ?, verification_status = ?, verification_label = ?, first_video_id = ?, first_subject = ?,
      first_lesson_title = ?, first_section_index = ?, first_section_title = ?, first_time_ms = ?, first_created_at = ?, updated_at = ? WHERE id = ?`)
      .run(JSON.stringify(subjects), status.status, status.label, first.video_id, first.subject_name, first.lesson_title,
        first.section_index, first.section_title, first.time_ms, first.video_created_at, Date.now(), nodeId)
  }

  _findCompatibleNode(keys, { incomingSubject, incomingDefinition }) {
    if (!keys.length) return null
    const placeholders = keys.map(() => '?').join(',')
    const rows = this.db.prepare(`
      SELECT DISTINCT n.* FROM node_keys k JOIN nodes n ON n.id = k.node_id WHERE k.key IN (${placeholders})
    `).all(...keys)
    if (!rows.length) return null
    const withSubjects = rows.map((row) => ({ row, subjects: parseJson(row.subjects, []) }))
    const compatible = withSubjects.filter(({ row, subjects }) => definitionCompatible({
      existingDefinition: row.definition, incomingDefinition, existingSubjects: subjects, incomingSubject,
    }))
    if (!compatible.length) return null
    const exact = compatible.find(({ row }) => keys.includes(conceptKey(row.name)))
    const chosen = exact || compatible.sort((a, b) => b.subjects.length - a.subjects.length)[0]
    return chosen.row
  }

  _ensureNode({ name, aliases, definition, subjectName, subjectId }) {
    const baseKey = conceptKey(name)
    const allKeys = [...new Set([baseKey, ...aliases.map(conceptKey)].filter(Boolean))]
    if (!allKeys.length) return null
    let node = this._findCompatibleNode(allKeys, { incomingSubject: subjectName, incomingDefinition: definition })
    const now = Date.now()
    if (!node) {
      const scoped = this.db.prepare('SELECT id FROM nodes WHERE merge_base = ?').get(baseKey)
      const idSeed = scoped ? `${baseKey}|${normalizeText(subjectName)}|${sha1(definition || name).slice(0, 6)}` : baseKey
      let id = `n_${sha1(idSeed).slice(0, 12)}`
      if (this.db.prepare('SELECT id FROM nodes WHERE id = ?').get(id)) id = `n_${sha1(idSeed + '|' + now + '|' + Math.random()).slice(0, 12)}`
      this.db.prepare(`INSERT INTO nodes(id, merge_base, name, aliases, definition, subjects, verification_status, verification_label, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'unverified', '尚未核验', ?, ?)`)
        .run(id, baseKey, clip(name, 40), JSON.stringify(aliases), clip(definition, 180), JSON.stringify([subjectName]), now, now)
      node = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(id)
    } else {
      const existingAliases = parseJson(node.aliases, [])
      const mergedAliases = [...existingAliases]
      for (const candidate of [name, ...aliases]) {
        if (!candidate) continue
        if (conceptKey(candidate) === conceptKey(node.name)) continue
        if (!mergedAliases.includes(candidate)) mergedAliases.push(candidate)
      }
      const nextDefinition = String(node.definition || '').trim() || clip(definition, 180)
      this.db.prepare('UPDATE nodes SET aliases = ?, definition = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(mergedAliases.slice(0, 10)), nextDefinition, now, node.id)
      node = { ...node, aliases: JSON.stringify(mergedAliases.slice(0, 10)), definition: nextDefinition }
    }
    const insertKey = this.db.prepare('INSERT OR IGNORE INTO node_keys(key, node_id) VALUES (?, ?)')
    for (const key of allKeys) insertKey.run(key, node.id)
    return { node: this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(node.id), keys: allKeys }
  }

  _strength(edge) {
    return [ORIGIN_RANK[edge.origin] ?? 0, CONFIDENCE_RANK[edge.confidence] ?? 1, edge.verification_status === 'verified' ? 1 : 0]
  }

  _isStronger(a, b) {
    const sa = this._strength(a)
    const sb = this._strength(b)
    for (let i = 0; i < sa.length; i++) {
      if (sa[i] !== sb[i]) return sa[i] > sb[i]
    }
    return false
  }

  _insertEdge({ fromNodeId, toNodeId, fromName, toName, type, description, origin, confidence, sourceVideoId, subjectName, lessonTitle, sectionIndex, sectionTitle, evidenceIds, timeMs, toMs, quote, verificationStatus, verificationLabel }) {
    const spec = RELATION_TYPES[type]
    if (!spec) return false
    if (!fromNodeId || !toNodeId || fromNodeId === toNodeId) return false
    let a = fromNodeId
    let b = toNodeId
    if (!spec.directed && a > b) { a = toNodeId; b = fromNodeId }
    const key = `${type}|${a}|${b}`
    const id = `e_${sha1(key).slice(0, 14)}`
    const now = Date.now()
    let existing = this.db.prepare('SELECT * FROM edges WHERE key = ?').get(key)
    if (spec.directed) {
      const reverse = this.db.prepare('SELECT * FROM edges WHERE key = ?').get(`${type}|${b}|${a}`)
      if (reverse) {
        const fresh = { origin, confidence, verification_status: verificationStatus }
        if (!this._isStronger(fresh, reverse)) return false
        this.db.prepare('DELETE FROM edges WHERE id = ?').run(reverse.id)
      }
    }
    const candidate = {
      id, key, from_node_id: a, to_node_id: b,
      from_name: spec.directed ? fromName : (a === fromNodeId ? fromName : toName),
      to_name: spec.directed ? toName : (a === fromNodeId ? toName : fromName),
      type, description: clip(description, 160), origin, confidence,
      source_video_id: sourceVideoId, subject_name: subjectName, lesson_title: lessonTitle,
      section_index: sectionIndex, section_title: sectionTitle, evidence_ids: JSON.stringify(evidenceIds),
      time_ms: timeMs, to_ms: toMs, quote: clip(quote, 200),
      verification_status: verificationStatus, verification_label: verificationLabel,
    }
    if (existing && !this._isStronger(candidate, existing)) return false
    if (existing) {
      this.db.prepare(`UPDATE edges SET from_node_id=?, to_node_id=?, from_name=?, to_name=?, description=?, origin=?, confidence=?,
        source_video_id=?, subject_name=?, lesson_title=?, section_index=?, section_title=?, evidence_ids=?, time_ms=?, to_ms=?, quote=?,
        verification_status=?, verification_label=?, updated_at=? WHERE key=?`)
        .run(candidate.from_node_id, candidate.to_node_id, candidate.from_name, candidate.to_name, candidate.description, candidate.origin, candidate.confidence,
          candidate.source_video_id, candidate.subject_name, candidate.lesson_title, candidate.section_index, candidate.section_title,
          candidate.evidence_ids, candidate.time_ms, candidate.to_ms, candidate.quote, candidate.verification_status, candidate.verification_label, now, key)
    } else {
      this.db.prepare(`INSERT INTO edges(id, key, from_node_id, to_node_id, from_name, to_name, type, description, origin, confidence,
        source_video_id, subject_name, lesson_title, section_index, section_title, evidence_ids, time_ms, to_ms, quote, verification_status, verification_label, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(candidate.id, candidate.key, candidate.from_node_id, candidate.to_node_id, candidate.from_name, candidate.to_name, candidate.type, candidate.description,
          candidate.origin, candidate.confidence, candidate.source_video_id, candidate.subject_name, candidate.lesson_title, candidate.section_index, candidate.section_title,
          candidate.evidence_ids, candidate.time_ms, candidate.to_ms, candidate.quote, candidate.verification_status, candidate.verification_label, now, now)
    }
    return true
  }

  _applyNote(entry) {
    const { videoId, subjectName, video, note, concepts, relations, hash, updatedAt } = entry
    this._removeNoteInternal(videoId)
    const conceptByName = new Map()
    const localKeys = new Map()
    for (const concept of concepts || []) {
      const name = cleanConceptName(concept.name)
      if (!isValidConceptName(name)) continue
      const aliases = [...new Set((concept.aliases || []).map((a) => cleanAlias(a, name)).filter(Boolean))].slice(0, 8)
      const ensured = this._ensureNode({ name, aliases, definition: clip(concept.definition, 180), subjectName, subjectId: entry.subjectId })
      if (!ensured) continue
      const node = ensured.node
      const now = Date.now()
      this.db.prepare(`INSERT INTO node_sources(node_id, video_id, subject_name, lesson_title, section_index, section_title, evidence_ids, time_ms, to_ms, quote, verification_status, verification_label, video_created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(node_id, video_id, section_index) DO UPDATE SET
          section_title=excluded.section_title, evidence_ids=excluded.evidence_ids, time_ms=excluded.time_ms, to_ms=excluded.to_ms,
          quote=excluded.quote, verification_status=excluded.verification_status, verification_label=excluded.verification_label`)
        .run(node.id, videoId, subjectName, entry.lessonTitle, concept.sectionIndex ?? -1, concept.sectionTitle || '', JSON.stringify(concept.evidenceIds || []),
          concept.timeMs ?? null, concept.toMs ?? null, clip(concept.quote || concept.definition, 200),
          concept.verificationStatus || 'unverified', concept.verificationLabel || '尚未核验', video.createdAt || now)
      this._recomputeNode(node.id)
      const stored = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(node.id)
      if (!stored) continue
      conceptByName.set(conceptKey(name), stored)
      for (const key of ensured.keys) localKeys.set(key, stored.id)
      for (const alias of aliases) localKeys.set(conceptKey(alias), stored.id)
    }
    for (const relation of relations || []) {
      const fromKey = conceptKey(relation.fromName || '')
      const toKey = conceptKey(relation.toName || '')
      const fromId = localKeys.get(fromKey) || conceptByName.get(fromKey)?.id
      const toId = localKeys.get(toKey) || conceptByName.get(toKey)?.id
      if (!fromId || !toId || fromId === toId) continue
      const fromNode = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(fromId)
      const toNode = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(toId)
      if (!fromNode || !toNode) continue
      const type = RELATION_TYPES[relation.type] ? relation.type : null
      if (!type) continue
      const origin = relation.origin === 'explicit' ? 'explicit' : 'inferred'
      const confidence = origin === 'inferred'
        ? (relation.confidence === 'low' ? 'low' : 'medium')
        : (['high', 'medium', 'low'].includes(relation.confidence) ? relation.confidence : 'medium')
      this._insertEdge({
        fromNodeId: fromId, toNodeId: toId,
        fromName: type === 'related' || type === 'contrast' ? fromNode.name : relation.fromName ? fromNode.name : fromNode.name,
        toName: toNode.name, type, description: relation.description || RELATION_TYPES[type].label,
        origin, confidence, sourceVideoId: videoId, subjectName, lessonTitle: entry.lessonTitle,
        sectionIndex: relation.sectionIndex, sectionTitle: relation.sectionTitle || '',
        evidenceIds: relation.evidenceIds || [], timeMs: relation.timeMs ?? null, toMs: relation.toMs ?? null,
        quote: relation.quote || '', verificationStatus: relation.verificationStatus || 'unverified',
        verificationLabel: relation.verificationLabel || '尚未核验',
      })
    }
    this.db.prepare(`INSERT INTO graph_notes(video_id, content_hash, subject_id, subject_name, lesson_title, updated_at, processed_at, concept_count, relation_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(video_id) DO UPDATE SET content_hash=excluded.content_hash, subject_id=excluded.subject_id, subject_name=excluded.subject_name,
        lesson_title=excluded.lesson_title, updated_at=excluded.updated_at, processed_at=excluded.processed_at, concept_count=excluded.concept_count, relation_count=excluded.relation_count`)
      .run(videoId, hash, entry.subjectId || null, subjectName, entry.lessonTitle, updatedAt || Date.now(), Date.now(), concepts?.length || 0, relations?.length || 0)
  }

  applyBuild(entries, removedVideoIds = []) {
    const nodesBefore = Number(this.db.prepare('SELECT COUNT(*) AS n FROM nodes').get().n)
    this._begin()
    try {
      for (const videoId of removedVideoIds) this._removeNoteInternal(videoId)
      for (const entry of entries) this._applyNote(entry)
      this._cleanupOrphans()
      const nodesAfter = Number(this.db.prepare('SELECT COUNT(*) AS n FROM nodes').get().n)
      const edgesAfter = Number(this.db.prepare('SELECT COUNT(*) AS n FROM edges').get().n)
      const truncated = nodesAfter > MAX_GRAPH_NODES || edgesAfter > MAX_GRAPH_EDGES
      if (nodesAfter > MAX_GRAPH_NODES || edgesAfter > MAX_GRAPH_EDGES) {
        this._pruneToLimits()
      }
      this.meta('built_at', Date.now())
      this.meta('last_error', '')
      this.meta('last_error_at', '')
      this._commit()
      return { truncated, nodesBefore, ...this.stats() }
    } catch (error) {
      this._rollback()
      throw error
    }
  }

  _pruneToLimits() {
    // 超出上限时优先保留出现次数多、关系多的节点，再清理孤立关系和来源。
    const nodes = this.db.prepare(`
      SELECT n.id, COUNT(DISTINCT s.id) AS occurrences, COUNT(DISTINCT e.id) AS degree
      FROM nodes n LEFT JOIN node_sources s ON s.node_id = n.id LEFT JOIN edges e ON (e.from_node_id = n.id OR e.to_node_id = n.id)
      GROUP BY n.id ORDER BY occurrences DESC, degree DESC, n.updated_at DESC
    `).all()
    for (const row of nodes.slice(MAX_GRAPH_NODES)) {
      this.db.prepare('DELETE FROM node_sources WHERE node_id = ?').run(row.id)
      this.db.prepare('DELETE FROM node_keys WHERE node_id = ?').run(row.id)
      this.db.prepare('DELETE FROM nodes WHERE id = ?').run(row.id)
    }
    const edges = this.db.prepare('SELECT id FROM edges ORDER BY updated_at DESC').all()
    for (const row of edges.slice(MAX_GRAPH_EDGES)) this.db.prepare('DELETE FROM edges WHERE id = ?').run(row.id)
    this._cleanupOrphans()
  }

  _ignoredKeys(kind) {
    return new Set(this.db.prepare('SELECT key FROM graph_ignored WHERE kind = ?').all(kind).map((r) => r.key))
  }

  _nodeSummary(row) {
    const sources = this.db.prepare('SELECT subject_name, video_id FROM node_sources WHERE node_id = ?').all(row.id)
    return {
      id: row.id,
      name: row.name,
      aliases: parseJson(row.aliases, []),
      definition: row.definition || '',
      subjects: parseJson(row.subjects, []),
      verificationStatus: row.verification_status,
      verificationLabel: row.verification_label,
      occurrenceCount: sources.length,
      videoCount: new Set(sources.map((s) => s.video_id)).size,
      firstSeen: {
        videoId: row.first_video_id, subject: row.first_subject, lessonTitle: row.first_lesson_title,
        sectionIndex: row.first_section_index, sectionTitle: row.first_section_title, timeMs: row.first_time_ms,
        timeLabel: row.first_time_ms != null ? hms(row.first_time_ms) : '',
      },
    }
  }

  _nodeKeys(row) {
    return [...new Set([row.name, ...parseJson(row.aliases, [])].map(conceptKey).filter(Boolean))]
  }

  searchConcepts(query, limit = 20) {
    const q = String(query ?? '').trim()
    const qCompact = conceptKey(q)
    const qTokens = tokenize(q)
    const nodes = this.db.prepare('SELECT * FROM nodes ORDER BY updated_at DESC').all()
    const ignoredEdges = this._ignoredKeys('edge')
    const edgeCounts = new Map()
    for (const e of this.db.prepare('SELECT from_node_id, to_node_id, key FROM edges').all()) {
      if (ignoredEdges.has(e.key)) continue
      edgeCounts.set(e.from_node_id, (edgeCounts.get(e.from_node_id) || 0) + 1)
      edgeCounts.set(e.to_node_id, (edgeCounts.get(e.to_node_id) || 0) + 1)
    }
    const scored = []
    for (const row of nodes) {
      const keys = this._nodeKeys(row)
      let textScore = 0
      if (qCompact) {
        for (const key of keys) {
          if (key === qCompact) textScore = Math.max(textScore, 120)
          else if (key.startsWith(qCompact) || qCompact.startsWith(key)) textScore = Math.max(textScore, 78 + Math.min(key.length, qCompact.length))
          else if (key.includes(qCompact) || qCompact.includes(key)) textScore = Math.max(textScore, 60)
        }
        const defTokens = tokenize(`${row.name} ${row.definition}`)
        for (const token of qTokens.keys()) if (defTokens.has(token) || keys.some((k) => k.includes(token))) textScore += 8
        if (textScore <= 0) continue
      }
      const summary = this._nodeSummary(row)
      const score = textScore + Math.min(summary.occurrenceCount, 6) * 2 + Math.min(edgeCounts.get(row.id) || 0, 8)
      scored.push({ ...summary, edgeCount: edgeCounts.get(row.id) || 0, score })
    }
    scored.sort((a, b) => b.score - a.score || b.occurrenceCount - a.occurrenceCount || a.name.localeCompare(b.name, 'zh-Hans-CN'))
    return scored.slice(0, Math.max(1, limit)).map(({ score, ...rest }) => rest)
  }

  _edgeView(row, perspectiveNodeId = null) {
    const spec = RELATION_TYPES[row.type] || { label: row.type, directed: true, sentence: (a, b) => `${a} → ${b}` }
    const fromName = row.from_name
    const toName = row.to_name
    let direction = 'both'
    if (perspectiveNodeId) {
      if (spec.directed) direction = row.from_node_id === perspectiveNodeId ? 'out' : 'in'
      else direction = 'both'
    }
    const ignored = this.db.prepare("SELECT 1 AS x FROM graph_ignored WHERE kind = 'edge' AND key = ?").get(row.key) ? true : false
    return {
      id: row.id,
      key: row.key,
      type: row.type,
      typeLabel: spec.label,
      directed: Boolean(spec.directed),
      fromNodeId: row.from_node_id,
      toNodeId: row.to_node_id,
      fromName,
      toName,
      direction,
      sentence: spec.sentence(fromName, toName),
      description: row.description,
      origin: row.origin,
      originLabel: row.origin === 'explicit' ? '笔记明确提到' : 'AI 推断',
      confidence: row.confidence,
      confidenceLabel: { high: '高', medium: '中', low: '低' }[row.confidence] || '低',
      verificationStatus: row.verification_status,
      verificationLabel: row.verification_label,
      evidenceIds: parseJson(row.evidence_ids, []),
      quote: row.quote,
      ignored,
      source: {
        videoId: row.source_video_id, subject: row.subject_name, lessonTitle: row.lesson_title,
        sectionIndex: row.section_index, sectionTitle: row.section_title,
        timeMs: row.time_ms, toMs: row.to_ms, timeLabel: row.time_ms != null ? hms(row.time_ms) : '',
      },
    }
  }

  getConcept(id) {
    const row = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(id)
    if (!row) return null
    const sources = this.db.prepare('SELECT * FROM node_sources WHERE node_id = ? ORDER BY video_created_at, video_id, section_index').all(id).map((s) => ({
      videoId: s.video_id, subject: s.subject_name, lessonTitle: s.lesson_title,
      sectionIndex: s.section_index >= 0 ? s.section_index : null, sectionTitle: s.section_title,
      evidenceIds: parseJson(s.evidence_ids, []), timeMs: s.time_ms, toMs: s.to_ms,
      timeLabel: s.time_ms != null ? hms(s.time_ms) : '', quote: s.quote,
      verificationStatus: s.verification_status, verificationLabel: s.verification_label,
    }))
    const edges = this.db.prepare('SELECT * FROM edges WHERE from_node_id = ? OR to_node_id = ?').all(id, id)
      .map((e) => this._edgeView(e, id))
      .filter((e) => !e.ignored)
      .sort((a, b) => (a.origin === b.origin ? 0 : a.origin === 'explicit' ? -1 : 1) || a.type.localeCompare(b.type))
    return {
      ...this._nodeSummary(row),
      sources,
      edges,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  overview({ query = '', limit = 60, subject = '' } = {}) {
    const maxNodes = Math.max(1, Math.min(Number(limit) || 60, 160))
    const q = String(query || '').trim()
    const subjectFilter = String(subject || '').trim()
    const ignoredEdges = this._ignoredKeys('edge')
    const allEdges = this.db.prepare('SELECT * FROM edges').all().filter((row) => !ignoredEdges.has(row.key))
    const edgeCounts = new Map()
    for (const row of allEdges) {
      edgeCounts.set(row.from_node_id, (edgeCounts.get(row.from_node_id) || 0) + 1)
      edgeCounts.set(row.to_node_id, (edgeCounts.get(row.to_node_id) || 0) + 1)
    }
    const allNodes = this.db.prepare('SELECT * FROM nodes ORDER BY updated_at DESC').all()
      .map((row) => ({ ...this._nodeSummary(row), edgeCount: edgeCounts.get(row.id) || 0 }))
    const subjectsOf = (node) => {
      const list = (Array.isArray(node.subjects) ? node.subjects : [])
        .map((item) => String(item || '').trim())
        .filter(Boolean)
      return list.length ? [...new Set(list)] : ['未分类']
    }
    const subjectBuckets = new Map()
    const bucketFor = (name) => {
      if (!subjectBuckets.has(name)) subjectBuckets.set(name, { name, nodes: 0, edges: 0, unverified: 0, list: [] })
      return subjectBuckets.get(name)
    }
    const nodeSubjects = new Map()
    for (const node of allNodes) {
      const subs = subjectsOf(node)
      nodeSubjects.set(node.id, subs)
      for (const name of subs) {
        const bucket = bucketFor(name)
        bucket.nodes += 1
        if (node.verificationStatus !== 'verified') bucket.unverified += 1
        bucket.list.push(node)
      }
    }
    for (const edge of allEdges) {
      const fromSubs = nodeSubjects.get(edge.from_node_id) || []
      const toSubs = new Set(nodeSubjects.get(edge.to_node_id) || [])
      for (const name of fromSubs) if (toSubs.has(name)) bucketFor(name).edges += 1
    }
    const subjects = [...subjectBuckets.values()].map((bucket) => ({
      name: bucket.name,
      nodes: bucket.nodes,
      edges: bucket.edges,
      unverified: bucket.unverified,
      topConcepts: bucket.list
        .slice()
        .sort((a, b) => (b.edgeCount + b.occurrenceCount) - (a.edgeCount + a.occurrenceCount) || a.name.localeCompare(b.name, 'zh-Hans-CN'))
        .slice(0, 5)
        .map((node) => ({ id: node.id, name: node.name, edgeCount: node.edgeCount })),
    })).sort((a, b) => b.nodes - a.nodes || b.edges - a.edges || a.name.localeCompare(b.name, 'zh-Hans-CN'))

    let nodes
    if (q) {
      nodes = this.searchConcepts(q, 1000)
      if (subjectFilter) nodes = nodes.filter((node) => subjectsOf(node).includes(subjectFilter))
      nodes = nodes.slice(0, maxNodes)
    } else {
      nodes = allNodes
        .filter((node) => !subjectFilter || subjectsOf(node).includes(subjectFilter))
        .sort((a, b) => (b.edgeCount + b.occurrenceCount) - (a.edgeCount + a.occurrenceCount) || a.name.localeCompare(b.name, 'zh-Hans-CN'))
        .slice(0, maxNodes)
    }
    const ids = nodes.map((n) => n.id)
    const idSet = new Set(ids)
    const edges = []
    if (ids.length) {
      for (const row of allEdges) {
        if (!idSet.has(row.from_node_id) || !idSet.has(row.to_node_id)) continue
        const spec = RELATION_TYPES[row.type] || { label: row.type, directed: true }
        edges.push({
          id: row.id, key: row.key, type: row.type, typeLabel: spec.label, directed: Boolean(spec.directed),
          from: row.from_node_id, to: row.to_node_id, fromName: row.from_name, toName: row.to_name,
          origin: row.origin, originLabel: row.origin === 'explicit' ? '笔记明确提到' : 'AI 推断',
          confidence: row.confidence, verificationStatus: row.verification_status, verificationLabel: row.verification_label,
        })
        if (edges.length >= 140) break
      }
    }
    const scopeNodes = subjectFilter ? allNodes.filter((node) => subjectsOf(node).includes(subjectFilter)) : allNodes
    const scopeIds = new Set(scopeNodes.map((node) => node.id))
    const totalEdges = subjectFilter
      ? allEdges.filter((row) => scopeIds.has(row.from_node_id) && scopeIds.has(row.to_node_id)).length
      : allEdges.length
    return {
      query: q,
      subject: subjectFilter,
      subjects,
      nodes,
      edges,
      totalNodes: scopeNodes.length,
      totalEdges,
      stats: this.stats(),
      mergeCandidates: this.mergeCandidates(),
    }
  }

  mergeCandidates() {
    const ignored = this._ignoredKeys('merge')
    const rows = this.db.prepare('SELECT * FROM nodes ORDER BY merge_base, updated_at').all()
    const groups = new Map()
    for (const row of rows) {
      if (!groups.has(row.merge_base)) groups.set(row.merge_base, [])
      groups.get(row.merge_base).push(row)
    }
    const out = []
    for (const [key, list] of groups) {
      if (list.length < 2 || ignored.has(key)) continue
      out.push({
        key,
        name: list[0].name,
        reason: '名称相同但定义或学科差异较大，未自动合并；请确认是否同一概念',
        nodes: list.map((row) => ({
          id: row.id, name: row.name, definition: row.definition || '',
          subjects: parseJson(row.subjects, []), verificationLabel: row.verification_label,
          occurrenceCount: Number(this.db.prepare('SELECT COUNT(*) AS n FROM node_sources WHERE node_id = ?').get(row.id)?.n || 0),
        })),
      })
    }
    return out
  }

  ignore({ kind, key, ignored = true }) {
    if (!['edge', 'merge'].includes(kind)) throw new Error('忽略类型必须是 edge 或 merge')
    const target = String(key || '').trim()
    if (!target) throw new Error('缺少要忽略的关系或合并候选')
    if (kind === 'edge') {
      let edge = this.db.prepare('SELECT key FROM edges WHERE id = ? OR key = ?').get(target, target)
      if (!edge) throw new Error('关系不存在')
      key = edge.key
    } else {
      const candidate = this.mergeCandidates().find((c) => c.key === target)
      if (!candidate) {
        const anyGroup = this.db.prepare('SELECT 1 AS x FROM nodes WHERE merge_base = ? LIMIT 1').get(target)
        if (!anyGroup) throw new Error('合并候选不存在')
      }
      key = target
    }
    if (ignored) {
      this.db.prepare('INSERT OR REPLACE INTO graph_ignored(kind, key, created_at) VALUES (?, ?, ?)').run(kind, key, Date.now())
    } else {
      this.db.prepare('DELETE FROM graph_ignored WHERE kind = ? AND key = ?').run(kind, key)
    }
    return { kind, key, ignored: Boolean(ignored) }
  }

  /** 为知识库检索提供轻量扩展词：概念别名 + 明确关系相邻概念。 */
  expandTerms(question, limit = 8) {
    const qCompact = conceptKey(question)
    if (!qCompact) return []
    const nodes = this.db.prepare('SELECT * FROM nodes').all()
    const matched = []
    for (const row of nodes) {
      const keys = this._nodeKeys(row)
      if (keys.some((k) => k.length >= 2 && qCompact.includes(k))) matched.push(row)
    }
    if (!matched.length) return []
    const terms = []
    const addTerm = (value) => {
      const name = cleanConceptName(value)
      const key = conceptKey(name)
      if (!key || key.length < 2) return
      if (qCompact.includes(key)) return
      if (!isValidConceptName(name)) return
      if (!terms.includes(name)) terms.push(name)
    }
    for (const row of matched) {
      addTerm(row.name)
      for (const alias of parseJson(row.aliases, [])) addTerm(alias)
      const neighborEdges = this.db.prepare("SELECT * FROM edges WHERE (from_node_id = ? OR to_node_id = ?) AND origin = 'explicit'").all(row.id, row.id)
      for (const edge of neighborEdges) {
        const otherId = edge.from_node_id === row.id ? edge.to_node_id : edge.from_node_id
        const other = this.db.prepare('SELECT name, aliases FROM nodes WHERE id = ?').get(otherId)
        if (!other) continue
        addTerm(other.name)
        for (const alias of parseJson(other.aliases, [])) addTerm(alias)
        if (terms.length >= limit) break
      }
      if (terms.length >= limit) break
    }
    return terms.slice(0, limit)
  }
}

export const MAX_GRAPH_NODES = 300
export const MAX_GRAPH_EDGES = 500
