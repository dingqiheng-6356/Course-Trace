const STATUS_META = {
  verified: { label: '证据已核验', tone: 'ok' },
  revised: { label: '部分结论已修订', tone: 'ok' },
  needs_review: { label: '部分结论待核对', tone: 'warn' },
  failed: { label: '证据校验未完成', tone: 'error' },
  skipped: { label: '尚未核验', tone: 'neutral' },
  unavailable: { label: '尚未核验', tone: 'neutral' },
  disabled: { label: '尚未核验', tone: 'neutral' },
}

const CLAIM_STATUS_LABELS = {
  supported: '有证据支持',
  partial: '部分支持',
  unsupported: '证据不足',
  contradicted: '与证据矛盾',
  unverified: '未核验',
  removed: '已移除',
}

export function verificationView(verification) {
  if (!verification || typeof verification !== 'object' || !verification.status) {
    return {
      status: 'none',
      label: '尚未核验',
      tone: 'neutral',
      message: '这份笔记还没有完成逐条证据核验。',
      counts: '',
      flagged: [],
      summary: null,
    }
  }
  const meta = STATUS_META[verification.status] || { label: '尚未核验', tone: 'neutral' }
  const summary = verification.summary || {}
  const bits = []
  if (summary.total) bits.push(`共 ${summary.total} 条结论`)
  if (summary.revised) bits.push(`已修订 ${summary.revised} 条`)
  if (summary.removed) bits.push(`已移除 ${summary.removed} 条`)
  if (summary.partial) bits.push(`部分支持 ${summary.partial} 条`)
  if (summary.unsupported) bits.push(`证据不足 ${summary.unsupported} 条`)
  if (summary.unverified) bits.push(`未核验 ${summary.unverified} 条`)
  const flagged = (verification.claims || [])
    .filter((claim) => claim && !claim.removed && (claim.status !== 'supported' || claim.repair === 'failed'))
    .map((claim) => ({
      id: claim.id || '',
      location: claim.location || '结论',
      status: claim.status || 'unverified',
      statusLabel: CLAIM_STATUS_LABELS[claim.status] || '待核对',
      reason: claim.reason || '',
      quotes: (claim.quotes || []).slice(0, 1),
      text: claim.finalText || claim.originalText || '',
    }))
  return {
    status: verification.status,
    label: meta.label,
    tone: meta.tone,
    message: verification.message || '',
    counts: bits.join(' · '),
    flagged,
    summary,
  }
}

export function pointVerificationFlag(item) {
  const v = item?.verification
  if (!v || typeof v !== 'object') return null
  if (v.status === 'partial') return { text: '部分支持', tone: 'warn', detail: v.reason || '' }
  if (v.status === 'unsupported') return { text: '证据不足', tone: 'warn', detail: v.reason || '' }
  if (v.status === 'contradicted') return { text: '与证据矛盾', tone: 'error', detail: v.reason || '' }
  if (v.status === 'unverified') return { text: '未核验', tone: 'error', detail: v.reason || '' }
  if (v.repair === 'revised') return { text: '已修订', tone: 'info', detail: v.reason || '' }
  if (v.repair === 'removed') return { text: '部分已移除', tone: 'info', detail: v.reason || '' }
  return null
}
