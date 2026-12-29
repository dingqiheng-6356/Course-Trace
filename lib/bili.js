import { stripHtml, titleSimilarity } from './util.js'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

function decodeXml(s) {
  return String(s || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(Number.parseInt(n, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&nbsp;/g, ' ')
    .trim()
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export class BiliError extends Error {
  constructor(message, { code = 'BILI_ERROR', status = null } = {}) {
    super(message)
    this.name = 'BiliError'
    this.code = code
    this.status = status
  }
}

export class BiliClient {
  constructor({ fetchImpl = globalThis.fetch, sleepImpl = sleep, timeoutMs = 12000, retries = 2 } = {}) {
    this.fetchImpl = fetchImpl
    this.sleep = sleepImpl
    this.timeoutMs = timeoutMs
    this.retries = retries
    this.buvid3 = null
  }

  async getBuvid3() {
    if (this.buvid3 !== null) return this.buvid3
    try {
      const res = await this.fetchImpl('https://api.bilibili.com/x/frontend/finger/spi', { headers: { 'User-Agent': UA } })
      const json = await res.json()
      this.buvid3 = String(json?.data?.b_3 || '')
    } catch {
      this.buvid3 = ''
    }
    return this.buvid3
  }

  async request(url, { json = true, timeoutMs = this.timeoutMs, retries = this.retries } = {}) {
    const buvid3 = await this.getBuvid3()
    let lastError
    for (let attempt = 0; attempt <= retries; attempt++) {
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(new Error('B 站请求超时')), timeoutMs)
      try {
        const res = await this.fetchImpl(url, {
          headers: {
            'User-Agent': UA,
            Referer: 'https://www.bilibili.com/',
            Accept: 'application/json, text/plain, */*',
            ...(buvid3 ? { Cookie: `buvid3=${buvid3}` } : {}),
          },
          signal: ac.signal,
        })
        if (!res.ok) {
          const err = new BiliError(`B 站接口 HTTP ${res.status}`, { code: res.status === 412 ? 'BILI_RATE_LIMIT' : 'BILI_HTTP', status: res.status })
          if (res.status === 412 || res.status >= 500 || res.status === 429) throw err
          throw Object.assign(err, { retryable: false })
        }
        const text = await res.text()
        return json ? JSON.parse(text) : text
      } catch (error) {
        lastError = error
        if (error?.retryable === false || attempt >= retries) break
        await this.sleep(1200 * Math.pow(2, attempt))
      } finally {
        clearTimeout(timer)
      }
    }
    if (lastError instanceof BiliError) throw lastError
    throw new BiliError(`B 站请求失败：${messageOf(lastError)}`, { code: 'BILI_NETWORK' })
  }

  async search(title) {
    const url = 'https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=' + encodeURIComponent(String(title || '').trim())
    const data = await this.request(url)
    if (data?.code !== 0) throw new BiliError(`B 站搜索接口失败：${data?.message || data?.code}`, { code: 'BILI_SEARCH' })
    const rows = (Array.isArray(data?.data?.result) ? data.data.result : [])
      .filter((r) => r && r.bvid)
      .map((r) => ({ bvid: r.bvid, title: stripHtml(r.title), author: r.author || '', similarity: titleSimilarity(title, stripHtml(r.title)) }))
      .sort((a, b) => b.similarity - a.similarity)
    const best = rows[0]
    const second = rows[1]
    if (!best || best.similarity < 0.62) return { found: false, reason: '没有足够相似的视频标题' }
    if (second && best.similarity - second.similarity < 0.06) return { found: false, reason: '多个视频标题相近，无法确定当前视频' }
    return { found: true, bvid: best.bvid, title: best.title, similarity: best.similarity }
  }

  async view(bvid) {
    const data = await this.request('https://api.bilibili.com/x/web-interface/view?bvid=' + encodeURIComponent(bvid))
    if (data?.code !== 0) throw new BiliError(`读取视频信息失败：${data?.message || data?.code}`, { code: 'BILI_VIEW' })
    const d = data.data || {}
    return {
      bvid: d.bvid || bvid,
      aid: d.aid,
      title: d.title || '',
      desc: d.desc || '',
      owner: d.owner?.name || '',
      stat: d.stat || {},
      durationSec: Number(d.duration) || 0,
      pubdate: Number(d.pubdate) || 0,
      tname: d.tname || '',
      pages: (Array.isArray(d.pages) ? d.pages : []).map((p, index) => ({ cid: String(p.cid), page: Number(p.page) || index + 1, part: p.part || '', durationSec: Number(p.duration) || 0 })),
      subtitle: d.subtitle || null,
    }
  }

  pickPage(view, wantedPage = 1) {
    const pages = view.pages || []
    if (!pages.length) {
      if (!view.cid) throw new BiliError('视频没有可用的分 P 信息', { code: 'BILI_NO_PAGE' })
      return { cid: String(view.cid), page: wantedPage, part: '', durationSec: view.durationSec || 0 }
    }
    return pages.find((p) => p.page === Number(wantedPage)) || pages[0]
  }

  async subtitles(bvid, cid) {
    const candidates = []
    try {
      const data = await this.request(`https://api.bilibili.com/x/player/v2?bvid=${encodeURIComponent(bvid)}&cid=${encodeURIComponent(cid)}`, { retries: 1 })
      for (const item of data?.data?.subtitle?.subtitles || []) candidates.push(item)
    } catch { /* 字幕接口不可用不影响其余证据 */ }
    if (!candidates.length) return []
    const preferred = [...candidates].sort((a, b) => {
      const score = (x) => /zh|中文|chs|zh-cn|ai-zh/i.test(`${x.lan || ''} ${x.lan_doc || ''}`) ? 0 : 1
      return score(a) - score(b)
    })
    const selected = preferred.find((x) => x.subtitle_url) || null
    if (!selected) return []
    let url = String(selected.subtitle_url)
    if (url.startsWith('//')) url = 'https:' + url
    try {
      const data = await this.request(url, { retries: 1 })
      return (Array.isArray(data?.body) ? data.body : [])
        .map((b) => ({ fromMs: Math.max(0, Math.round(Number(b.from) * 1000)), toMs: Math.max(0, Math.round(Number(b.to) * 1000)), text: stripHtml(b.content) }))
        .filter((x) => x.text)
    } catch {
      return []
    }
  }

  async danmaku(cid) {
    try {
      const xml = await this.request(`https://comment.bilibili.com/${encodeURIComponent(cid)}.xml`, { json: false, retries: 1 })
      const out = []
      const seen = new Set()
      const re = /<d\s+p="([^"]*)"[^>]*>([\s\S]*?)<\/d>/g
      let m
      while ((m = re.exec(xml)) !== null && out.length < 240) {
        const text = decodeXml(m[2]).replace(/\s+/g, ' ').trim()
        if (!text || (text.startsWith('[') && text.endsWith(']'))) continue
        const key = text.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        out.push({ text, timeMs: Math.max(0, Math.round((Number(m[1].split(',')[0]) || 0) * 1000)) })
      }
      return out
    } catch {
      return null
    }
  }

  async comments(aid) {
    try {
      const data = await this.request(`https://api.bilibili.com/x/v2/reply?type=1&oid=${encodeURIComponent(aid)}&sort=2&ps=20&pn=1`, { retries: 1 })
      if (data?.code !== 0) return null
      return (data?.data?.replies || []).map((r) => ({
        text: String(r?.content?.message || '').replace(/\s+/g, ' ').trim(),
        likes: Number(r?.like) || 0,
        author: r?.member?.uname || '',
        time: Number(r?.ctime) ? Number(r.ctime) * 1000 : null,
      })).filter((r) => r.text).slice(0, 20)
    } catch {
      return null
    }
  }

  async tags(bvid) {
    try {
      const data = await this.request(`https://api.bilibili.com/x/tag/archive/tags?bvid=${encodeURIComponent(bvid)}`, { retries: 1 })
      return (Array.isArray(data?.data) ? data.data : []).map((x) => String(x?.tag_name || '').trim()).filter(Boolean).slice(0, 20)
    } catch {
      return []
    }
  }

  /**
   * 对一个已确定的分 P 抓快照。视频信息失败是致命错误；字幕、弹幕、评论失败
   * 独立记录为缺失，绝不伪造空列表。
   */
  async snapshot({ bvid, aid, page = 1 }) {
    const view = await this.view(bvid)
    const picked = this.pickPage(view, page)
    const resolvedAid = aid || view.aid
    const [subtitles, danmaku, comments, tags] = await Promise.all([
      this.subtitles(bvid, picked.cid),
      this.danmaku(picked.cid),
      this.comments(resolvedAid),
      this.tags(bvid),
    ])
    return {
      fetchedAt: Date.now(),
      bvid,
      aid: resolvedAid,
      cid: picked.cid,
      page: picked.page,
      part: picked.part || '',
      title: view.title,
      desc: view.desc || '',
      tags,
      owner: view.owner || '',
      durationSec: picked.durationSec || view.durationSec || 0,
      stat: view.stat,
      pubdate: view.pubdate,
      tname: view.tname,
      subtitles,
      danmaku,
      comments,
      availability: {
        transcript: subtitles.length > 0,
        danmaku: danmaku !== null,
        comments: comments !== null,
        danmakuCount: danmaku?.length ?? 0,
        commentsCount: comments?.length ?? 0,
        transcriptCount: subtitles.length,
      },
    }
  }
}
