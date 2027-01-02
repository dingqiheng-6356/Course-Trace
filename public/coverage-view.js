export function formatHms(ms) {
  if (ms === undefined || ms === null || !Number.isFinite(Number(ms))) return ''
  const s = Math.max(0, Math.round(Number(ms) / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const x = s % 60
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}` : `${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}`
}

export function frameEvidenceLabel({ count = 0, status = '', range = null } = {}) {
  const n = Number(count) || 0
  if (n > 0 || status === 'available') {
    let label = `画面文字 ${n}`
    if (range && Number.isFinite(Number(range.fromMs)) && Number.isFinite(Number(range.toMs))) {
      label += ` · ${formatHms(range.fromMs)}–${formatHms(range.toMs)}`
    }
    return label
  }
  if (status === 'failed') return '画面 未提取'
  if (status === 'unavailable') return '画面 本机不可用'
  if (status === 'skipped') return '画面 未采集'
  if (status === 'empty' || status === 'no_text') return '画面 未识别到文字'
  if (status === 'disabled') return '画面 未启用'
  return null
}

export function vlmEvidenceLabel({ count = 0, status = '', range = null } = {}) {
  const n = Number(count) || 0
  if (n > 0 || status === 'available') {
    let label = `画面解读 ${n}`
    if (range && Number.isFinite(Number(range.fromMs)) && Number.isFinite(Number(range.toMs))) {
      label += ` · ${formatHms(range.fromMs)}–${formatHms(range.toMs)}`
    }
    return label
  }
  if (status === 'disabled') return '画面解读 未启用'
  if (status === 'unconfigured') return '画面解读 未配置'
  if (status === 'unavailable') return '画面解读 不可用'
  if (status === 'failed') return '画面解读 失败'
  if (status === 'empty') return '画面解读 无有效输出'
  if (status === 'skipped') return '画面解读 未采集'
  return null
}

export function cleanCoverageNote(text) {
  return String(text || '')
    .replace(/本地语音转写|语音转写|机器转写|自动转写|转写/g, '课程讲解')
    .replace(/字幕|章节正文/g, '讲解内容')
    .replace(/OCR/gi, '画面文字')
}
