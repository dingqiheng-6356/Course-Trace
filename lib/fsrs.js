/**
 * 本地实现的 FSRS-5 调度器（公开算法，无第三方依赖，纯函数、确定性）。
 * 参考公开的 FSRS-5 参数与公式（19 个默认权重、遗忘曲线与难度/稳定性更新），
 * 所有时间计算都使用调用方传入的 now（毫秒时间戳），不在算法内部读取系统时钟。
 */
export const FSRS_VERSION = 'FSRS-5'
export const FSRS_WEIGHTS = Object.freeze([
  0.40255, 1.18385, 3.173, 15.69105, 7.1949, 0.5345, 1.4604, 0.0046, 1.54575, 0.1192,
  1.01925, 1.9395, 0.11, 0.29605, 2.2698, 0.2315, 2.9898, 0.51655, 0.6621,
])

export const CARD_STATES = Object.freeze({ new: 0, learning: 1, review: 2, relearning: 3 })
export const STATE_LABELS = Object.freeze({ 0: '新卡', 1: '学习中', 2: '复习中', 3: '重学中' })
export const RATING_LABELS = Object.freeze({ 1: '重来', 2: '困难', 3: '良好', 4: '简单' })
export const RATING_EN = Object.freeze({ 1: 'Again', 2: 'Hard', 3: 'Good', 4: 'Easy' })

export const DAY_MS = 86400000
export const LEARNING_STEP_MS = 10 * 60 * 1000
const DECAY = -0.5
const FACTOR = 19 / 81
const w = FSRS_WEIGHTS
const MAX_INTERVAL_DAYS = 36500

function clampDifficulty(value) {
  if (!Number.isFinite(value)) return 5
  return Math.min(10, Math.max(1, value))
}

function clampStability(value) {
  if (!Number.isFinite(value)) return 0.1
  return Math.min(365000, Math.max(0.1, value))
}

function round6(value) {
  return Math.round(value * 1e6) / 1e6
}

export function normalizeRating(value) {
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase()
    const map = { again: 1, hard: 2, good: 3, easy: 4, '1': 1, '2': 2, '3': 3, '4': 4, 重来: 1, 困难: 2, 良好: 3, 简单: 4 }
    if (map[s]) return map[s]
  }
  const n = Number(value)
  if (Number.isInteger(n) && n >= 1 && n <= 4) return n
  throw new Error('评分必须是 1（重来）、2（困难）、3（良好）或 4（简单）')
}

export function initDifficulty(rating) {
  return clampDifficulty(w[4] - w[5] * (rating - 3))
}

export function initStability(rating) {
  return clampStability(w[rating - 1])
}

/** 遗忘曲线：t 天后回忆成功的概率，S 为稳定性（天）。 */
export function retrievability(elapsedDays, stability) {
  if (!(stability > 0)) return 0
  const t = Math.max(0, Number(elapsedDays) || 0)
  return Math.pow(1 + FACTOR * t / stability, DECAY)
}

/** 由稳定性计算目标保持率下的间隔天数（默认保持率 0.9 时约为 S 天）。 */
export function nextIntervalDays(stability, retention = 0.9) {
  const s = clampStability(stability)
  const r = Math.min(0.99, Math.max(0.7, Number(retention) || 0.9))
  const raw = (s / FACTOR) * (Math.pow(r, 1 / DECAY) - 1)
  return Math.min(MAX_INTERVAL_DAYS, Math.max(1, Math.round(raw)))
}

export function nextDifficulty(difficulty, rating) {
  const d = clampDifficulty(difficulty)
  const next = w[7] * initDifficulty(4) + (1 - w[7]) * (d - w[6] * (rating - 3))
  return clampDifficulty(next)
}

/** 成功回忆（Hard/Good/Easy）后的稳定性更新。 */
export function nextRecallStability(difficulty, stability, r, rating) {
  const d = clampDifficulty(difficulty)
  const s = clampStability(stability)
  const hardPenalty = rating === 2 ? w[15] : 1
  const easyBonus = rating === 4 ? w[16] : 1
  const growth = Math.exp(w[8]) * (11 - d) * Math.pow(s, -w[9]) * (Math.exp((1 - r) * w[10]) - 1) * hardPenalty * easyBonus
  return clampStability(s * (1 + growth))
}

/** 遗忘（Again）后的稳定性更新。 */
export function nextForgetStability(difficulty, stability, r) {
  const d = clampDifficulty(difficulty)
  const s = clampStability(stability)
  const next = w[11] * Math.pow(d, -w[12]) * (Math.pow(s + 1, w[13]) - 1) * Math.exp((1 - r) * w[14])
  return clampStability(next)
}

/** FSRS-5 同日/短期复习的稳定性更新。 */
export function shortTermStability(stability, rating) {
  const s = clampStability(stability)
  return clampStability(s * Math.exp(w[17] * (rating - 3 + w[18])))
}

export function emptyFsrsState() {
  return {
    state: CARD_STATES.new,
    due: null,
    stability: 0,
    difficulty: 0,
    elapsedDays: 0,
    scheduledDays: 0,
    reps: 0,
    lapses: 0,
    lastReview: null,
  }
}

/**
 * 对一张卡片应用一次用户评分，返回新的 FSRS 状态与本次复习日志。
 * card 可以是数据库行（snake_case）或领域对象（camelCase），只读取调度字段。
 */
export function scheduleCard(card, rating, now, { retention = 0.9 } = {}) {
  if (!Number.isFinite(Number(now))) throw new Error('复习时间无效')
  const at = Math.round(Number(now))
  const grade = normalizeRating(rating)
  const src = card || {}
  const read = (camel, snake) => (src[camel] !== undefined ? src[camel] : src[snake])
  const prevState = Number.isInteger(Number(read('state', 'state'))) ? Number(read('state', 'state')) : CARD_STATES.new
  const lastReviewRaw = read('lastReview', 'last_review')
  const lastReview = lastReviewRaw != null && Number.isFinite(Number(lastReviewRaw)) ? Number(lastReviewRaw) : null
  let stability = Number(read('stability', 'stability')) || 0
  let difficulty = Number(read('difficulty', 'difficulty')) || 0
  let reps = Number(read('reps', 'reps')) || 0
  let lapses = Number(read('lapses', 'lapses')) || 0
  let state = prevState
  let due = null
  let scheduledDays = 0
  let elapsedDays = 0
  if (lastReview != null && at > lastReview) elapsedDays = (at - lastReview) / DAY_MS

  reps += 1
  if (prevState === CARD_STATES.new) {
    difficulty = initDifficulty(grade)
    stability = initStability(grade)
    if (grade === 1) {
      state = CARD_STATES.learning
      due = at + LEARNING_STEP_MS
      scheduledDays = 0
    } else {
      state = CARD_STATES.review
      scheduledDays = nextIntervalDays(stability, retention)
      due = at + scheduledDays * DAY_MS
    }
  } else if (prevState === CARD_STATES.learning || prevState === CARD_STATES.relearning) {
    difficulty = nextDifficulty(difficulty || initDifficulty(3), grade)
    const r = retrievability(elapsedDays, stability)
    stability = stability > 0 ? shortTermStability(stability, grade) : initStability(grade)
    if (grade === 1) {
      state = prevState === CARD_STATES.learning ? CARD_STATES.learning : CARD_STATES.relearning
      due = at + LEARNING_STEP_MS
      scheduledDays = 0
    } else {
      state = CARD_STATES.review
      scheduledDays = nextIntervalDays(stability, retention)
      due = at + scheduledDays * DAY_MS
    }
    void r
  } else {
    const r = retrievability(elapsedDays, stability)
    difficulty = nextDifficulty(difficulty || initDifficulty(3), grade)
    if (grade === 1) {
      lapses += 1
      state = CARD_STATES.relearning
      stability = nextForgetStability(difficulty, stability > 0 ? stability : initStability(grade), r)
      due = at + LEARNING_STEP_MS
      scheduledDays = 0
    } else {
      state = CARD_STATES.review
      stability = nextRecallStability(difficulty, stability > 0 ? stability : initStability(grade), r, grade)
      scheduledDays = nextIntervalDays(stability, retention)
      due = at + scheduledDays * DAY_MS
    }
  }

  stability = round6(clampStability(stability))
  difficulty = round6(clampDifficulty(difficulty))
  const roundedDue = Math.round(due)
  return {
    state,
    due: roundedDue,
    stability,
    difficulty,
    elapsedDays: Math.round(elapsedDays * 1e4) / 1e4,
    scheduledDays,
    reps,
    lapses,
    lastReview: at,
    reviewLog: {
      rating: grade,
      stateBefore: prevState,
      stateAfter: state,
      stability,
      difficulty,
      elapsedDays: Math.round(elapsedDays * 1e4) / 1e4,
      scheduledDays,
      due: roundedDue,
      reviewedAt: at,
    },
  }
}
