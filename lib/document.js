import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { citationsFor } from './evidence.js'
import { ensureDir, fileStamp, hms, sha256 } from './util.js'

/** 同一门课的不同分 P 是不同课节；在展示和 Word 中带上分 P 标题，避免只看到总标题。 */
export function lessonTitle(video = {}) {
  const title = String(video.title || '').trim()
  const part = String(video.part || '').trim()
  if (!part || part === title) return title
  return title ? `${title} · ${part}` : part
}

export function findPython(configured = null) {
  if (configured) {
    const r = spawnSync(configured, ['--version'], { timeout: 8000, windowsHide: true })
    if (r.status === 0) return configured
    throw new Error(`配置的 Python 不可用：${configured}`)
  }
  const candidates = []
  try {
    const root = join(homedir(), '.dsh', 'dsh-runtimes')
    for (const name of readdirSync(root)) candidates.push(join(root, name, 'dependencies', 'python', 'python.exe'))
  } catch { /* use PATH */ }
  candidates.push('python', 'python3')
  for (const candidate of candidates) {
    try {
      const r = spawnSync(candidate, ['--version'], { timeout: 8000, windowsHide: true })
      if (r.status === 0) return candidate
    } catch { /* try next */ }
  }
  throw new Error('找不到可用于生成 Word 的 Python（需要 python-docx）')
}

function hydrateNote(note, evidence) {
  const map = (item) => ({ ...item, citations: citationsFor(item.evidenceIds || [], evidence) })
  return {
    ...note,
    sections: (note.sections || []).map((s) => ({ ...s, points: (s.points || []).map(map), extensions: (s.extensions || []).map(map) })),
    pitfalls: (note.pitfalls || []).map(map),
    audienceInsights: (note.audienceInsights || []).map(map),
  }
}

function videoMeta(video, note) {
  return {
    title: lessonTitle(video) || note.title,
    url: video.url || '',
    author: video.author || '',
    duration: hms(video.durationMs),
    date: fileStamp(video.createdAt),
    bvid: video.bvid,
    page: video.page,
    part: video.part || '',
    keywords: note.keywords || [],
  }
}

export function buildVideoView({ video, subject, note, evidence, coverage }) {
  return {
    kind: 'video',
    title: lessonTitle(video),
    subject: { name: subject?.name || '未分类' },
    video: videoMeta(video, note),
    note: hydrateNote(note, evidence),
    verification: note.verification || null,
    coverage,
  }
}

export function buildHandbookView({ subject, notes }) {
  return {
    kind: 'handbook',
    title: `${subject.name} · 学习手册`,
    generatedAtDisplay: new Date().toLocaleString('zh-CN', { hour12: false }),
    subject,
    videos: notes.map(({ video, note, evidence }) => ({
      ...videoMeta(video, note),
      summary: note.summary,
      takeaways: note.takeaways,
      sections: hydrateNote(note, evidence).sections,
      pitfalls: hydrateNote(note, evidence).pitfalls,
      audienceInsights: hydrateNote(note, evidence).audienceInsights,
      reviewQuestions: note.reviewQuestions || [],
      coverageNote: note.coverageNote || '',
      verification: note.verification || null,
    })),
  }
}

export function buildOverviewView({ subjects, videosBySubject }) {
  const all = []
  for (const s of subjects) {
    const vs = videosBySubject.get(s.id) || []
    for (const v of vs) all.push({ title: lessonTitle(v), date: fileStamp(v.createdAt), subject: s.name })
  }
  all.sort((a, b) => a.date.localeCompare(b.date))
  return {
    kind: 'overview',
    title: 'CourseTrace · 课程总览',
    generatedAtDisplay: new Date().toLocaleString('zh-CN', { hour12: false }),
    subjects,
    videos: all,
  }
}

/**
 * 渲染到临时文件，只有 Python 成功且文件非空时才替换目标。目标若已存在且
 * 与 expectedOldHash 不同，说明被外部编辑过，先保存副本。
 */
export function renderDocx({ python, scriptPath, data, outPath, expectedOldHash = null, backupDir = null }) {
  ensureDir(dirname(outPath))
  let backup = null
  if (existsSync(outPath)) {
    const old = sha256(readFileSync(outPath))
    if (expectedOldHash && old !== expectedOldHash) {
      const dir = backupDir || join(dirname(outPath), '.backups')
      ensureDir(dir)
      backup = join(dir, `${basename(outPath)}.${Date.now()}.bak.docx`)
      copyFileSync(outPath, backup)
    } else if (!expectedOldHash) {
      const dir = backupDir || join(dirname(outPath), '.backups')
      ensureDir(dir)
      backup = join(dir, `${basename(outPath)}.${Date.now()}.bak.docx`)
      copyFileSync(outPath, backup)
    }
  }
  const token = randomUUID().slice(0, 8)
  const input = join(dirname(outPath), `.coursetrace-render-${token}.json`)
  const tmpOut = join(dirname(outPath), `.coursetrace-render-${token}.docx`)
  try {
    writeFileSync(input, JSON.stringify(data), 'utf8')
    const r = spawnSync(python, [scriptPath, input, tmpOut], { encoding: 'utf8', timeout: 180000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 })
    if (r.status !== 0) throw new Error(`Word 渲染失败：${String(r.stderr || r.stdout || 'Python 退出异常').trim().slice(0, 600)}`)
    if (!existsSync(tmpOut) || statSync(tmpOut).size < 1024) throw new Error('Word 渲染未产出有效文件')
    renameSync(tmpOut, outPath)
    const hash = sha256(readFileSync(outPath))
    return { path: outPath, sha256: hash, backup }
  } finally {
    for (const p of [input, tmpOut]) { try { if (existsSync(p)) rmSync(p, { force: true }) } catch { /* ignore */ } }
  }
}

export function existingHash(path) {
  try { return existsSync(path) ? sha256(readFileSync(path)) : null } catch { return null }
}
