export function lessonDisplayTitle(title = '', part = '') {
  const base = String(title || '').trim()
  const lesson = String(part || '').trim()
  if (!lesson || lesson === base || base.includes(lesson)) return base
  return base ? `${base} · ${lesson}` : lesson
}

/**
 * 决定“实时总结”该展示哪一课。
 * 优先级：正在整理 → 当前已确认的视频 → 正在确认的当前候选（不能回退到旧笔记）→ 最近笔记。
 * 用户主动点开某篇已有笔记时，尊重用户选择。
 */
export function chooseSummaryTarget({ selectedVideoId = null, hasActiveJob = false, current = {}, latestNoteId = null } = {}) {
  if (hasActiveJob && !selectedVideoId) return { kind: 'progress' }
  if (!selectedVideoId && current?.matched && current.title && !current.videoId) return { kind: 'pending-current', title: lessonDisplayTitle(current.title, current.part) }
  const videoId = selectedVideoId || current?.videoId || latestNoteId
  return videoId ? { kind: 'note', videoId } : { kind: 'empty' }
}
