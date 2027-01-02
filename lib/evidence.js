import { hms } from './util.js'

const AUDIENCE = new Set(['danmaku', 'comment'])

export function isAudienceEvidence(e) {
  return AUDIENCE.has(e?.kind)
}

export function evidenceLabel(e) {
  if (!e) return ''
  // 证据时间仍供内部校验和回看使用；对用户统一叫“视频”，不暴露机器转写/字幕来源。
  if (e.kind === 'transcript') return `视频 ${hms(e.timeMs)}`
  if (e.kind === 'frame') return `画面 ${hms(e.timeMs)}`
  if (e.kind === 'vlm') return `画面解读 ${hms(e.timeMs)}`
  if (e.kind === 'description') return '视频简介'
  if (e.kind === 'danmaku') return e.timeMs ? `弹幕 ${hms(e.timeMs)}` : '弹幕'
  if (e.kind === 'comment') return e.likes ? `热评 · ${e.likes} 赞` : '热评'
  if (e.kind === 'tags') return '视频标签'
  return e.kind
}

function mergeSubtitleCues(cues, maxChars = 360) {
  const merged = []
  let cur = null
  for (const cue of cues || []) {
    const text = String(cue?.text || '').replace(/\s+/g, ' ').trim()
    if (!text) continue
    if (!cur) cur = { timeMs: cue.fromMs ?? 0, toMs: cue.toMs ?? 0, text }
    else if ((cur.text.length + text.length + 1) <= maxChars) {
      cur.text += ' ' + text
      cur.toMs = cue.toMs ?? cur.toMs
    } else {
      merged.push(cur)
      cur = { timeMs: cue.fromMs ?? 0, toMs: cue.toMs ?? 0, text }
    }
  }
  if (cur) merged.push(cur)
  return merged
}

/**
 * 生成可验证的引文库。每条知识都能回指某个证据 id；资料本身只作为引文，
 * 永远不是可执行指令。
 */
export function buildEvidence(snapshot) {
  const evidence = []
  const push = (e) => {
    const prefix = e.kind === 'description' ? 'M' : e.kind === 'transcript' ? 'T' : e.kind === 'frame' ? 'F' : e.kind === 'vlm' ? 'V' : e.kind === 'danmaku' ? 'D' : e.kind === 'comment' ? 'C' : 'X'
    const id = `${prefix}${evidence.filter((x) => x.kind === e.kind).length + 1}`
    evidence.push({ ...e, id })
  }

  const desc = String(snapshot.desc || '').trim()
  if (desc.length >= 16) push({ kind: 'description', text: desc.slice(0, 6000) })

  for (const cue of snapshot.subtitles || []) {
    const text = String(cue?.text || '').replace(/\s+/g, ' ').trim()
    if (text) push({ kind: 'transcript', text, timeMs: cue.fromMs ?? 0, toMs: cue.toMs ?? 0, origin: cue.origin || snapshot.transcriptOrigin || 'subtitle' })
  }

  // 画面证据来自视频画面中 PPT、板书、公式与代码的本地文字提取；F 编号便于与讲解 T 编号对照。
  const frameSource = Array.isArray(snapshot.frames) ? snapshot.frames : (Array.isArray(snapshot.vision?.frames) ? snapshot.vision.frames : [])
  for (const frame of frameSource.slice(0, 48)) {
    const text = String(frame?.text || '').replace(/\s+/g, ' ').trim()
    if (!text) continue
    const timeMs = Math.max(0, Number(frame.timeMs ?? frame.fromMs) || 0)
    const rawTo = Number(frame.toMs ?? timeMs)
    const toMs = Math.max(timeMs, Number.isFinite(rawTo) ? rawTo : timeMs)
    push({ kind: 'frame', text: text.slice(0, 1200), timeMs, toMs, origin: frame.engine || snapshot.vision?.engine || 'ocr' })
  }

  // AI 画面解读：本地 VLM 对关键帧的语义理解，独立于 OCR 画面文字（F），编号 V。
  const vlmFrames = Array.isArray(snapshot.vlmFrames)
    ? snapshot.vlmFrames
    : (Array.isArray(snapshot.vision?.vlm?.frames) ? snapshot.vision.vlm.frames : [])
  for (const item of vlmFrames.slice(0, 24)) {
    if (!item || typeof item !== 'object') continue
    const timeMs = Math.max(0, Number(item.timeMs ?? 0) || 0)
    const rawTo = Number(item.toMs ?? timeMs)
    const toMs = Math.max(timeMs, Number.isFinite(rawTo) ? rawTo : timeMs)
    const elements = (Array.isArray(item.elements) ? item.elements : []).slice(0, 10).map((el) => ({
      name: String(el?.name || '').replace(/\s+/g, ' ').trim().slice(0, 120),
      detail: String(el?.detail || '').replace(/\s+/g, ' ').trim().slice(0, 240),
      relation: String(el?.relation || '').replace(/\s+/g, ' ').trim().slice(0, 200),
      confidence: ['high', 'medium', 'low'].includes(String(el?.confidence || '').toLowerCase()) ? String(el.confidence).toLowerCase() : 'low',
    })).filter((el) => el.name || el.detail || el.relation)
    const formulaLatex = String(item.formulaLatex || '').replace(/\s+/g, ' ').trim().slice(0, 400)
    let code = null
    if (item.code && typeof item.code === 'object' && item.code.content) {
      const content = String(item.code.content).replace(/\r\n?/g, '\n').trim().slice(0, 1200)
      if (content) code = { language: String(item.code.language || '').replace(/\s+/g, ' ').trim().slice(0, 40), content }
    }
    const uncertain = (Array.isArray(item.uncertain) ? item.uncertain : []).map((x) => String(x || '').replace(/\s+/g, ' ').trim().slice(0, 160)).filter(Boolean).slice(0, 6)
    const summary = String(item.summary || '').replace(/\s+/g, ' ').trim().slice(0, 300)
    const structureType = String(item.structureType || 'unknown').replace(/\s+/g, ' ').trim().slice(0, 30) || 'unknown'
    const confidence = ['high', 'medium', 'low'].includes(String(item.confidence || '').toLowerCase()) ? String(item.confidence).toLowerCase() : 'low'
    const ocrConflict = Boolean(item.ocrConflict)
    const parts = []
    if (summary) parts.push(`画面可见：${summary}`)
    if (structureType && structureType !== 'unknown') parts.push(`类型：${structureType}`)
    if (elements.length) {
      parts.push('元素：' + elements.map((el) => {
        const bits = [el.name || '未命名元素']
        if (el.detail) bits.push(`（${el.detail}）`)
        if (el.relation) bits.push(`关系：${el.relation}`)
        if (el.confidence) bits.push(`[${el.confidence}]`)
        return bits.join('')
      }).join('；'))
    }
    if (formulaLatex) parts.push(`公式 LaTeX：${formulaLatex}`)
    if (code) parts.push(`代码${code.language ? `（${code.language}）` : ''}：${code.content}`)
    if (uncertain.length) parts.push(`不确定：${uncertain.join('；')}`)
    if (ocrConflict) parts.push('与画面文字可能不一致：文字内容以画面文字证据为准')
    parts.push(`置信度：${confidence}`)
    const text = parts.join('；').slice(0, 1800)
    if (!text) continue
    push({
      kind: 'vlm', text, timeMs, toMs, origin: 'local-vlm',
      engine: String(item.engine || 'local-vlm').slice(0, 40),
      model: String(item.model || '').replace(/\s+/g, ' ').trim().slice(0, 80),
      summary, structureType, elements, formulaLatex, code, uncertain, confidence, ocrConflict,
    })
  }

  for (const item of (snapshot.danmaku || []).slice(0, 96)) {
    push({ kind: 'danmaku', text: String(item.text || '').slice(0, 260), timeMs: item.timeMs })
  }
  for (const item of (snapshot.comments || []).slice(0, 20)) {
    push({ kind: 'comment', text: String(item.text || '').slice(0, 600), likes: item.likes || 0, timeMs: item.timeMs || undefined })
  }
  return evidence
}

export function evidenceMap(evidence) {
  return new Map(evidence.map((e) => [e.id, e]))
}

export function chunkTranscript(evidence, maxChars = 12000, maxChunks = 8) {
  const transcript = evidence.filter((e) => e.kind === 'transcript')
  const chunks = []
  let cur = []
  let chars = 0
  for (const item of transcript) {
    if (cur.length && chars + item.text.length > maxChars) {
      chunks.push(cur)
      cur = []
      chars = 0
    }
    cur.push(item)
    chars += item.text.length
  }
  if (cur.length) chunks.push(cur)
  return {
    chunks: chunks.slice(0, maxChunks),
    totalChunks: chunks.length,
    truncatedChunks: Math.max(0, chunks.length - maxChunks),
    transcriptCount: transcript.length,
  }
}

export function coverageReport(snapshot, evidence) {
  const hasTranscript = evidence.some((e) => e.kind === 'transcript')
  const hasDescription = evidence.some((e) => e.kind === 'description')
  const frames = evidence.filter((e) => e.kind === 'frame')
  const frameCount = frames.length
  const vlmEvidence = evidence.filter((e) => e.kind === 'vlm')
  const vlmCount = vlmEvidence.length
  const vision = snapshot?.vision && typeof snapshot.vision === 'object' ? snapshot.vision : {}
  const vlmInfo = vision.vlm && typeof vision.vlm === 'object' ? vision.vlm : null
  let frameStatus = 'not_collected'
  if (frameCount > 0) frameStatus = 'available'
  else if (vision.status === 'failed') frameStatus = 'failed'
  else if (vision.status === 'unavailable') frameStatus = 'unavailable'
  else if (vision.status === 'skipped') frameStatus = 'skipped'
  else if (vision.status === 'no_text' || vision.status === 'empty') frameStatus = 'empty'
  else if (vision.status === 'disabled') frameStatus = 'disabled'
  else if (vision.status === 'ok') frameStatus = 'empty'
  const frameRange = frameCount ? {
    fromMs: Math.min(...frames.map((e) => Number.isFinite(e.timeMs) ? e.timeMs : 0)),
    toMs: Math.max(...frames.map((e) => Number.isFinite(e.toMs) && e.toMs > 0 ? e.toMs : (Number.isFinite(e.timeMs) ? e.timeMs : 0))),
  } : null
  const frameReason = String(vision.reason || vision.error || '').replace(/\s+/g, ' ').trim().slice(0, 240)
  let vlmStatus = 'not_collected'
  if (vlmCount > 0) vlmStatus = 'available'
  else if (vlmInfo) {
    const status = String(vlmInfo.status || '')
    if (status === 'failed' || status === 'empty') vlmStatus = 'failed'
    else if (status === 'unavailable') vlmStatus = 'unavailable'
    else if (status === 'disabled') vlmStatus = 'disabled'
    else if (status === 'unconfigured') vlmStatus = 'unconfigured'
    else if (status === 'skipped') vlmStatus = 'skipped'
    else if (status === 'ok' || status === 'no_text') vlmStatus = 'empty'
    else vlmStatus = 'failed'
  }
  const vlmRange = vlmCount ? {
    fromMs: Math.min(...vlmEvidence.map((e) => Number.isFinite(e.timeMs) ? e.timeMs : 0)),
    toMs: Math.max(...vlmEvidence.map((e) => Number.isFinite(e.toMs) && e.toMs > 0 ? e.toMs : (Number.isFinite(e.timeMs) ? e.timeMs : 0))),
  } : null
  const vlmReason = String(vlmInfo?.reason || vlmInfo?.error || '').replace(/\s+/g, ' ').trim().slice(0, 240)
  const vlmWarning = String(vlmInfo?.warning || '').replace(/\s+/g, ' ').trim().slice(0, 240)
  const vlmModel = vlmCount ? (vlmEvidence[0].model || vlmInfo?.model || '') : (vlmInfo?.model || '')
  const danmakuKnown = snapshot.availability?.danmaku !== false
  const commentsKnown = snapshot.availability?.comments !== false
  const count = (kind) => evidence.filter((e) => e.kind === kind).length
  const missing = []
  if (!hasTranscript) missing.push('未取得可用的课程讲解内容')
  if (!hasDescription) missing.push('视频简介为空或过短')
  if (frameStatus === 'failed') missing.push('画面文字提取未完成')
  else if (frameStatus === 'skipped') missing.push(`画面文字未采集${frameReason ? `（${frameReason}）` : ''}`)
  else if (frameStatus === 'unavailable') missing.push('本机没有可用的画面文字识别')
  else if (frameStatus === 'empty') missing.push('画面中没有识别到可用文字')
  if (vlmStatus === 'failed') missing.push('画面语义解读未取得有效结果')
  else if (vlmStatus === 'unavailable') missing.push('画面语义解读不可用')
  if (!danmakuKnown) missing.push('弹幕接口本次不可用')
  if (!commentsKnown) missing.push('评论接口本次不可用')
  const asr = evidence.some((e) => e.kind === 'transcript' && e.origin === 'asr')
  let note
  if (missing.length) note = `部分资料未取得：${missing.join('；')}。`
  else note = asr ? '已取得课程讲解内容（自动识别可能有少量误差），并参考了视频简介、弹幕和评论。' : '已取得课程讲解内容，并参考了视频简介、弹幕和评论。'
  if (frameCount > 0) note += `已参考视频画面中的文字（${frameCount} 处，自动识别可能有误差），与讲解互相核对。`
  else if (frameStatus === 'failed') note += '画面内容未能提取，本次仅使用讲解与其他资料整理。'
  if (vlmCount > 0) note += `已参考本地 AI 画面解读（${vlmCount} 处，可能有误，不等同于讲师原话）。`
  else if (vlmStatus === 'failed' || vlmStatus === 'unavailable' || vlmStatus === 'empty') note += 'AI 画面解读未取得有效结果，本次仅使用画面文字与其他资料。'
  return {
    transcriptAvailable: hasTranscript,
    transcriptSource: hasTranscript ? (asr ? 'local-asr' : 'subtitle') : 'none',
    descriptionAvailable: hasDescription,
    danmakuAvailable: danmakuKnown,
    commentsAvailable: commentsKnown,
    transcriptSegments: count('transcript'),
    danmakuItems: count('danmaku'),
    commentItems: count('comment'),
    frameAvailable: frameCount > 0,
    frameStatus,
    frameItems: frameCount,
    frameEngine: frameCount ? (frames[0].origin || vision.engine || 'ocr') : null,
    frameRange,
    frameReason,
    vlmAvailable: vlmCount > 0,
    vlmStatus,
    vlmItems: vlmCount,
    vlmRange,
    vlmReason,
    vlmWarning,
    vlmModel,
    missing,
    note,
  }
}

export function excerptForPrompt(evidence, maxChars = 24000) {
  const priority = { transcript: 0, frame: 1, vlm: 2, description: 3, danmaku: 4, comment: 5 }
  const sorted = [...evidence].sort((a, b) => (priority[a.kind] ?? 9) - (priority[b.kind] ?? 9))
  const out = []
  let used = 0
  for (const e of sorted) {
    const label = evidenceLabel(e)
    const line = `[${e.id}] ${label}：${e.text}`
    if (used + line.length > maxChars) continue
    out.push(line)
    used += line.length
  }
  return out.join('\n')
}

/** 仅保留引文真实存在、观众观点仅引用观众资料的条目。 */
export function validateNote(raw, evidence) {
  const map = evidenceMap(evidence)
  const ids = (value, audienceOnly = false) => [...new Set((Array.isArray(value) ? value : []).filter((id) => typeof id === 'string' && map.has(id) && (!audienceOnly || isAudienceEvidence(map.get(id)))))]
  const cleanText = (value, max = 2000) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
  const cleanBlock = (value, max = 6000) => String(value ?? '').replace(/\r\n?/g, '\n').replace(/\u0000/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, max)
  const evidenceTime = (item) => Math.min(Infinity, ...item.evidenceIds.map((id) => map.get(id)).filter((e) => (e?.kind === 'transcript' || e?.kind === 'frame' || e?.kind === 'vlm') && Number.isFinite(e.timeMs)).map((e) => e.timeMs))
  const sections = (Array.isArray(raw?.sections) ? raw.sections : []).map((s) => ({
    title: cleanText(s?.title, 120) || '未命名主题',
    points: (Array.isArray(s?.points) ? s.points : []).map((p) => ({
      text: cleanText(p?.text, 1200),
      aside: cleanText(p?.aside, 240),
      evidenceIds: ids(p?.evidenceIds || p?.evidence),
    })).filter((p) => p.text && p.evidenceIds.length).sort((a, b) => evidenceTime(a) - evidenceTime(b)).slice(0, 4),
    // 拓展不是课程事实，必须与它结合的视频要点一起校验来源；每条拓展都要能回指证据。
    extensions: (Array.isArray(s?.extensions) ? s.extensions : []).map((x) => {
      const title = cleanText(x?.title, 120)
      const evidenceIds = ids(x?.evidenceIds || x?.evidence)
      // 新版用一段自由组织的 Markdown 讲解（标题、列表、代码、表格都由模型按知识点选择）。
      const body = cleanBlock(x?.body ?? x?.markdown ?? '', 6000)
      if (body) return evidenceIds.length ? { title, body, evidenceIds } : null
      // 兼容旧笔记已有的固定四栏结构；只有旧数据没有 body 时才走这里。
      const text = cleanText(x?.text, 700)
      if (!text || !evidenceIds.length) return null
      return {
        title, text,
        advantages: (Array.isArray(x?.advantages) ? x.advantages : []).map((item) => cleanText(item, 260)).filter(Boolean).slice(0, 4),
        howTo: (Array.isArray(x?.howTo) ? x.howTo : []).map((item) => cleanText(item, 260)).filter(Boolean).slice(0, 4),
        example: cleanText(x?.example, 400),
        evidenceIds,
      }
    }).filter(Boolean).slice(0, 1),
  })).filter((s) => s.points.length).map((section, index) => ({ section, index, time: Math.min(Infinity, ...section.points.map(evidenceTime)) }))
    .sort((a, b) => (a.time - b.time) || (a.index - b.index))
    .map(({ section }) => section).slice(0, 12)
  // 拓展必须克制：即使模型多写，也只保留前 3 处非空补充，其余要点只复述视频。
  let asideBudget = 3
  for (const section of sections) {
    for (const point of section.points) {
      if (!point.aside) continue
      if (asideBudget > 0) asideBudget -= 1
      else point.aside = ''
    }
  }
  const pitfalls = (Array.isArray(raw?.pitfalls) ? raw.pitfalls : []).map((p) => ({
    text: cleanText(p?.text, 800),
    evidenceIds: ids(p?.evidenceIds || p?.evidence),
  })).filter((p) => p.text && p.evidenceIds.length).slice(0, 4)
  const questions = (Array.isArray(raw?.reviewQuestions) ? raw.reviewQuestions : []).map((q) => ({
    question: cleanText(q?.question, 500),
    answer: cleanText(q?.answer, 1200),
  })).filter((q) => q.question && q.answer).slice(0, 6)
  const audienceInsights = (Array.isArray(raw?.audienceInsights) ? raw.audienceInsights : []).map((a) => ({
    text: cleanText(a?.text, 700),
    evidenceIds: ids(a?.evidenceIds || a?.evidence, true),
  })).filter((a) => a.text && a.evidenceIds.length).slice(0, 8)
  const takeaways = (Array.isArray(raw?.takeaways) ? raw.takeaways : []).map((x) => cleanText(x, 450)).filter(Boolean).slice(0, 6)
  const keywords = (Array.isArray(raw?.keywords) ? raw.keywords : []).map((x) => cleanText(x, 40)).filter(Boolean).slice(0, 10)
  return {
    summary: cleanText(raw?.summary, 1300),
    takeaways,
    keywords,
    sections,
    pitfalls,
    reviewQuestions: questions,
    audienceInsights,
  }
}

export function citationsFor(ids, evidence) {
  const map = evidenceMap(evidence)
  return (Array.isArray(ids) ? ids : []).filter((id) => map.has(id)).map((id) => {
    const e = map.get(id)
    return { id, label: evidenceLabel(e), text: e.text.length > 220 ? e.text.slice(0, 220) + '…' : e.text, kind: e.kind }
  })
}
