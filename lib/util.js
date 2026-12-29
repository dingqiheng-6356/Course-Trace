import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync, renameSync, readFileSync, existsSync, statSync } from 'node:fs'
import { dirname, resolve, sep } from 'node:path'

export const now = () => Date.now()
export const newId = (prefix) => `${prefix}${randomUUID().replaceAll('-', '').slice(0, 16)}`

export function ensureDir(p) {
  mkdirSync(p, { recursive: true })
  return p
}

export function atomicWrite(file, data) {
  ensureDir(dirname(file))
  const tmp = `${file}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`
  writeFileSync(tmp, data)
  renameSync(tmp, file)
}

export function readJson(file, fallback = null) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return fallback }
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

export function sha1(value) {
  return createHash('sha1').update(value).digest('hex')
}

/** 文件名只保留文字和安全的连接符，且永远落在给定目录内。 */
export function safeName(raw, fallback = '未命名', max = 80) {
  let s = String(raw ?? '').replace(/[\u0000-\u001f<>:"/\\|?*]+/g, ' ').replace(/\s+/g, ' ').trim()
  s = s.replace(/[. ]+$/g, '').slice(0, max).trim()
  if (!s || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(s)) return fallback
  return s
}

export function within(root, file) {
  const r = resolve(root)
  const f = resolve(file)
  return f === r || f.startsWith(r + sep)
}

export function fileStamp(ms = now()) {
  const d = new Date(ms)
  const z = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`
}

export function hms(ms) {
  if (ms === undefined || ms === null || !Number.isFinite(Number(ms))) return ''
  const s = Math.max(0, Math.round(Number(ms) / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const x = s % 60
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}` : `${m}:${String(x).padStart(2, '0')}`
}

export function fileExists(p) {
  try { return existsSync(p) && statSync(p).isFile() } catch { return false }
}

export function firstNonEmpty(...values) {
  return values.find((v) => typeof v === 'string' && v.trim())?.trim() || ''
}

export function stripHtml(s) {
  return String(s || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/\u00a0/g, ' ')
    .replace(/\r/g, '')
    .trim()
}

export function cleanTitle(raw) {
  const suffixes = [
    ' - Google Chrome', ' - Microsoft Edge', ' - Mozilla Firefox', ' - Chromium', ' - Opera', ' - Brave',
    ' - 谷歌浏览器', ' - 微软 Edge', ' - 火狐浏览器', ' - 360极速浏览器',
    '_哔哩哔哩_bilibili', '_哔哩哔哩', ' - 哔哩哔哩', ' - bilibili', '-bilibili', ' - Bilibili',
  ]
  let t = String(raw || '').trim()
  let changed = true
  while (changed) {
    changed = false
    for (const suffix of suffixes) {
      if (t.endsWith(suffix)) { t = t.slice(0, -suffix.length).trim(); changed = true }
    }
  }
  return t
}

export function normTitle(s) {
  return String(s || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

export function titleSimilarity(a, b) {
  const na = normTitle(a)
  const nb = normTitle(b)
  if (!na || !nb) return 0
  if (na === nb) return 1
  if (na.includes(nb) || nb.includes(na)) return Math.min(na.length, nb.length) / Math.max(na.length, nb.length) * 0.9 + 0.1
  const bigrams = (s) => { const m = new Set(); for (let i = 0; i < s.length - 1; i++) m.add(s.slice(i, i + 2)); return m }
  const A = bigrams(na)
  const B = bigrams(nb)
  if (!A.size || !B.size) return 0
  let inter = 0
  for (const x of A) if (B.has(x)) inter++
  return (2 * inter) / (A.size + B.size)
}

export function errorText(error) {
  if (error instanceof Error) return error.message || error.name
  return String(error ?? '未知错误')
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function parseBvUrl(value) {
  let u
  try { u = new URL(String(value || '')) } catch { return null }
  const host = u.hostname.toLowerCase()
  if (!/(^|\.)bilibili\.com$/.test(host)) return null
  const m = u.pathname.match(/\/video\/(BV[0-9A-Za-z]+|av\d+)/i)
  if (!m) return null
  let id = m[1]
  if (/^av/i.test(id)) id = id.toLowerCase()
  else id = 'BV' + id.slice(2)
  const pRaw = Number(u.searchParams.get('p') || 1)
  const page = Number.isInteger(pRaw) && pRaw > 0 ? pRaw : 1
  return { id, page, url: `https://www.bilibili.com/video/${id}/?p=${page}` }
}
