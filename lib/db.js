import { DatabaseSync } from 'node:sqlite'
import { ensureDir } from './util.js'
import { dirname } from 'node:path'

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS subjects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  aliases TEXT NOT NULL DEFAULT '[]',
  keywords TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS videos (
  id TEXT PRIMARY KEY,
  bvid TEXT NOT NULL,
  cid TEXT,
  page INTEGER NOT NULL DEFAULT 1,
  part TEXT,
  url TEXT,
  title TEXT NOT NULL,
  author TEXT,
  duration_ms INTEGER,
  subject_id TEXT,
  status TEXT NOT NULL,
  coverage TEXT,
  metadata TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS signals (
  key TEXT PRIMARY KEY,
  video_id TEXT,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS jobs (
  video_id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS notes (
  video_id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL,
  note TEXT NOT NULL,
  evidence TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS documents (
  key TEXT PRIMARY KEY,
  video_id TEXT,
  subject_id TEXT,
  kind TEXT NOT NULL,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  video_id TEXT PRIMARY KEY,
  session_id TEXT,
  refs TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL,
  message_id TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS memories (
  video_id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  note TEXT,
  error TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`

function parseJson(value, fallback) {
  try { return value == null ? fallback : JSON.parse(value) } catch { return fallback }
}

function boolInt(value) {
  return value ? 1 : 0
}

export class TraceStore {
  constructor(file) {
    ensureDir(dirname(file))
    this.file = file
    this.db = new DatabaseSync(file)
    this.db.exec(SCHEMA)
  }

  close() {
    try { this.db.close() } catch { /* already closed */ }
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const value = fn()
      this.db.exec('COMMIT')
      return value
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch { /* ignore */ }
      throw error
    }
  }

  meta(key, value) {
    if (value === undefined) {
      const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key)
      return row?.value
    }
    this.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value))
    return value
  }

  get paused() {
    return this.meta('paused') === '1'
  }

  set paused(value) {
    this.meta('paused', value ? '1' : '0')
  }

  listSubjects() {
    return this.db.prepare('SELECT * FROM subjects ORDER BY created_at, name').all().map((row) => ({
      id: row.id,
      name: row.name,
      aliases: parseJson(row.aliases, []),
      keywords: parseJson(row.keywords, []),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }))
  }

  getSubject(id) {
    const row = this.db.prepare('SELECT * FROM subjects WHERE id = ?').get(id)
    if (!row) return null
    return {
      id: row.id,
      name: row.name,
      aliases: parseJson(row.aliases, []),
      keywords: parseJson(row.keywords, []),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  insertSubject({ id, name, aliases = [], keywords = [], createdAt, updatedAt }) {
    this.db.prepare('INSERT INTO subjects(id, name, aliases, keywords, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, name, JSON.stringify(aliases), JSON.stringify(keywords), createdAt, updatedAt)
    return this.getSubject(id)
  }

  updateSubject(id, { name, aliases, keywords, updatedAt }) {
    const old = this.getSubject(id)
    if (!old) throw new Error(`学科不存在：${id}`)
    this.db.prepare('UPDATE subjects SET name = ?, aliases = ?, keywords = ?, updated_at = ? WHERE id = ?')
      .run(name ?? old.name, JSON.stringify(aliases ?? old.aliases), JSON.stringify(keywords ?? old.keywords), updatedAt, id)
    return this.getSubject(id)
  }

  getVideo(id) {
    const row = this.db.prepare('SELECT * FROM videos WHERE id = ?').get(id)
    if (!row) return null
    return {
      id: row.id,
      bvid: row.bvid,
      cid: row.cid,
      page: row.page,
      part: row.part,
      url: row.url,
      title: row.title,
      author: row.author,
      durationMs: row.duration_ms,
      subjectId: row.subject_id,
      status: row.status,
      coverage: parseJson(row.coverage, null),
      metadata: parseJson(row.metadata, {}),
      error: row.error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  insertVideo(v) {
    const t = v.createdAt ?? Date.now()
    this.db.prepare(`INSERT INTO videos
      (id, bvid, cid, page, part, url, title, author, duration_ms, subject_id, status, coverage, metadata, error, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(v.id, v.bvid, v.cid ?? null, v.page ?? 1, v.part ?? null, v.url ?? null, v.title, v.author ?? null, v.durationMs ?? null, v.subjectId ?? null, v.status ?? 'queued', v.coverage ? JSON.stringify(v.coverage) : null, JSON.stringify(v.metadata ?? {}), v.error ?? null, t, v.updatedAt ?? t)
    return this.getVideo(v.id)
  }

  updateVideo(id, patch) {
    const old = this.getVideo(id)
    if (!old) throw new Error(`视频不存在：${id}`)
    const n = { ...old, ...patch }
    this.db.prepare(`UPDATE videos SET cid=?, page=?, part=?, url=?, title=?, author=?, duration_ms=?, subject_id=?, status=?, coverage=?, metadata=?, error=?, updated_at=? WHERE id=?`)
      .run(n.cid ?? null, n.page ?? 1, n.part ?? null, n.url ?? null, n.title, n.author ?? null, n.durationMs ?? null, n.subjectId ?? null, n.status, n.coverage ? JSON.stringify(n.coverage) : null, JSON.stringify(n.metadata ?? {}), n.error ?? null, n.updatedAt ?? Date.now(), id)
    return this.getVideo(id)
  }

  getSignal(key) {
    const row = this.db.prepare('SELECT * FROM signals WHERE key = ?').get(key)
    if (!row) return null
    return { key: row.key, videoId: row.video_id, status: row.status, createdAt: row.created_at, updatedAt: row.updated_at }
  }

  insertSignal({ key, videoId = null, status, createdAt = Date.now() }) {
    this.db.prepare('INSERT INTO signals(key, video_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(key, videoId, status, createdAt, createdAt)
    return this.getSignal(key)
  }

  updateSignal(key, { videoId, status }) {
    this.db.prepare('UPDATE signals SET video_id = COALESCE(?, video_id), status = ?, updated_at = ? WHERE key = ?')
      .run(videoId ?? null, status, Date.now(), key)
  }

  deleteSignal(key) {
    this.db.prepare('DELETE FROM signals WHERE key = ?').run(key)
  }

  insertJob(videoId, { state = 'queued', attempts = 0, nextAt = Date.now(), error = null, createdAt = Date.now() } = {}) {
    this.db.prepare('INSERT INTO jobs(video_id, state, attempts, next_at, error, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(videoId, state, attempts, nextAt, error, createdAt, createdAt)
      .changes
    return this.getJob(videoId)
  }

  getJob(videoId) {
    const row = this.db.prepare('SELECT * FROM jobs WHERE video_id = ?').get(videoId)
    if (!row) return null
    return { videoId: row.video_id, state: row.state, attempts: row.attempts, nextAt: row.next_at, error: row.error, createdAt: row.created_at, updatedAt: row.updated_at }
  }

  updateJob(videoId, patch) {
    const old = this.getJob(videoId)
    if (!old) throw new Error(`任务不存在：${videoId}`)
    const n = { ...old, ...patch }
    this.db.prepare('UPDATE jobs SET state=?, attempts=?, next_at=?, error=?, updated_at=? WHERE video_id=?')
      .run(n.state, n.attempts, n.nextAt, n.error ?? null, Date.now(), videoId)
    return this.getJob(videoId)
  }

  dueJobs(at = Date.now(), limit = 20) {
    return this.db.prepare(`SELECT video_id FROM jobs WHERE state IN ('queued','retry') AND next_at <= ? ORDER BY created_at LIMIT ?`).all(at, limit).map((r) => r.video_id)
  }

  listJobs(limit = 30) {
    return this.db.prepare('SELECT * FROM jobs ORDER BY updated_at DESC LIMIT ?').all(limit).map((row) => ({
      videoId: row.video_id, state: row.state, attempts: row.attempts, nextAt: row.next_at, error: row.error, createdAt: row.created_at, updatedAt: row.updated_at,
    }))
  }

  saveNote({ videoId, subjectId, note, evidence }) {
    const t = Date.now()
    this.db.prepare(`INSERT INTO notes(video_id, subject_id, note, evidence, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(video_id) DO UPDATE SET subject_id=excluded.subject_id, note=excluded.note, evidence=excluded.evidence, updated_at=excluded.updated_at`)
      .run(videoId, subjectId, JSON.stringify(note), JSON.stringify(evidence), t, t)
  }

  getNote(videoId) {
    const row = this.db.prepare('SELECT * FROM notes WHERE video_id = ?').get(videoId)
    if (!row) return null
    return { videoId: row.video_id, subjectId: row.subject_id, note: parseJson(row.note, {}), evidence: parseJson(row.evidence, []), createdAt: row.created_at, updatedAt: row.updated_at }
  }

  notesForSubject(subjectId) {
    return this.db.prepare('SELECT n.*, v.title, v.bvid, v.cid, v.page, v.url, v.author, v.duration_ms, v.created_at AS video_created_at FROM notes n JOIN videos v ON v.id=n.video_id WHERE n.subject_id=? ORDER BY v.created_at, v.id').all(subjectId).map((row) => ({
      videoId: row.video_id, subjectId: row.subject_id, note: parseJson(row.note, {}), evidence: parseJson(row.evidence, []), video: { id: row.video_id, title: row.title, bvid: row.bvid, cid: row.cid, page: row.page, url: row.url, author: row.author, durationMs: row.duration_ms, createdAt: row.video_created_at },
    }))
  }

  saveDocument({ key, videoId = null, subjectId = null, kind, path, sha256 }) {
    const t = Date.now()
    this.db.prepare(`INSERT INTO documents(key, video_id, subject_id, kind, path, sha256, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET path=excluded.path, sha256=excluded.sha256, updated_at=excluded.updated_at`)
      .run(key, videoId, subjectId, kind, path, sha256, t, t)
  }

  getDocument(key) {
    const row = this.db.prepare('SELECT * FROM documents WHERE key = ?').get(key)
    if (!row) return null
    return { key: row.key, videoId: row.video_id, subjectId: row.subject_id, kind: row.kind, path: row.path, sha256: row.sha256, createdAt: row.created_at, updatedAt: row.updated_at }
  }

  getSession(videoId) {
    const row = this.db.prepare('SELECT * FROM sessions WHERE video_id=?').get(videoId)
    if (!row) return null
    return { videoId: row.video_id, sessionId: row.session_id, refs: parseJson(row.refs, []), status: row.status, messageId: row.message_id, error: row.error, createdAt: row.created_at, updatedAt: row.updated_at }
  }

  saveSession(s) {
    const old = this.getSession(s.videoId) ?? {}
    const n = { ...old, ...s }
    const t = Date.now()
    this.db.prepare(`INSERT INTO sessions(video_id, session_id, refs, status, message_id, error, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(video_id) DO UPDATE SET session_id=excluded.session_id, refs=excluded.refs, status=excluded.status, message_id=excluded.message_id, error=excluded.error, updated_at=excluded.updated_at`)
      .run(n.videoId, n.sessionId ?? null, JSON.stringify(n.refs ?? []), n.status ?? 'pending', n.messageId ?? null, n.error ?? null, n.createdAt ?? t, t)
    return this.getSession(s.videoId)
  }

  saveMemory(videoId, { status, note = null, error = null }) {
    this.db.prepare(`INSERT INTO memories(video_id, status, note, error, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(video_id) DO UPDATE SET status=excluded.status, note=excluded.note, error=excluded.error, updated_at=excluded.updated_at`)
      .run(videoId, status, note, error, Date.now())
  }

  getMemory(videoId) {
    const row = this.db.prepare('SELECT * FROM memories WHERE video_id=?').get(videoId)
    return row ? { status: row.status, note: row.note, error: row.error, updatedAt: row.updated_at } : null
  }

  stats() {
    const count = (sql) => Number(this.db.prepare(sql).get().n)
    return {
      subjects: count('SELECT COUNT(*) AS n FROM subjects'),
      videos: count('SELECT COUNT(*) AS n FROM videos'),
      notes: count('SELECT COUNT(*) AS n FROM notes'),
      sessions: count("SELECT COUNT(*) AS n FROM sessions WHERE status='delivered'"),
      queued: count("SELECT COUNT(*) AS n FROM jobs WHERE state IN ('queued','processing','retry')"),
      failed: count("SELECT COUNT(*) AS n FROM jobs WHERE state='failed'"),
    }
  }
}

export { boolInt }
