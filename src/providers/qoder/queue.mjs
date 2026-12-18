// 10605 RESOURCE_LIMIT 排队票据（queue_retry.go 的 JS 移植，2026-12 版）。
//
// 上游可以拒绝一个请求并在 body 里塞「排队票据」：
//   HTTP/Sse 信封 -> code 10605 -> subCode RESOURCE_LIMIT/CALL_COUNT_LIMIT
//   -> {isQueued:true, modelKey, queueType, retryAfterSeconds, queueCount, waitTime}
//
// 票据不是账号故障：按票据自身的等待建议重试（有预算上限），等不了就快速
// 失败（queue_limit 文案，宿主换号/换模型）。v0.8.69 起对浅队列（queueCount
// <= 5）允许更长等待（75s 上限）且每个模型 5 分钟内只等一次；队头票据
// （queueCount=0）直接快速重试最多 4 轮。

export const QUEUE_CODE = "10605"
export const QUEUE_SUB_CODE = "RESOURCE_LIMIT"
const QUEUE_MARKER = "queue_limit"
const QUEUE_HEAD_MARKER = "queue_head"

const MAX_ATTEMPTS = 2
const FAST_ATTEMPTS = 4
const FAST_BACKOFF_MS = 700
const WAIT_DEFAULT_MS = 30_000
const WAIT_CAP_MS = 45_000
const WAIT_CAP_SHALLOW_MS = 90_000
const TOTAL_BUDGET_MS = 240_000
const WAIT_CEILING_MS = 15_000
const WAIT_CEILING_SHALLOW_MS = 75_000
const SHALLOW_DEPTH = 5
const FAST_WINDOW_MS = 12_000
const SLOW_WINDOW_MS = 5 * 60_000

/** 宽松数字解析：数字 / 数字字符串 / null → number。 */
function num(v) {
  if (v === undefined || v === null) return 0
  if (typeof v === "number") return Number.isFinite(v) ? v : 0
  if (typeof v === "string") {
    const n = Number(v.trim())
    return Number.isFinite(n) ? n : 0
  }
  return 0
}

function scalarString(v) {
  if (typeof v === "string") return v.trim()
  if (typeof v === "number" && Number.isFinite(v)) return String(v)
  return ""
}

function jsonObjectString(v) {
  if (typeof v !== "string") return ""
  const t = v.trim()
  return t.startsWith("{") ? t : ""
}

/**
 * 解析排队票据（可嵌在 message/details 多层 JSON 字符串里）。
 * @param {string} body
 * @returns {any} sig（detected=false 表示不是 10605 票据）
 */
export function parseQueueSignal(body) {
  const sig = {
    detected: false,
    retryAfterMs: 0,
    estWaitMs: 0,
    queueDepth: 0,
    depthSeen: false,
    emptyQueue: false,
    subCode: "",
    queueType: "",
    modelKey: "",
    status: 0,
  }
  walkQueueBody(String(body ?? "").trim(), sig, 0)
  if (sig.detected) {
    if (sig.retryAfterMs <= 0) sig.retryAfterMs = WAIT_DEFAULT_MS
    if (sig.depthSeen && sig.queueDepth === 0) {
      sig.emptyQueue = true
      sig.retryAfterMs = FAST_BACKOFF_MS
    }
  }
  return sig
}

function walkQueueBody(s, sig, depth) {
  if (depth > 4 || !s.startsWith("{")) return
  /** @type {any} */
  let obj
  try {
    obj = JSON.parse(s)
  } catch {
    return
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return

  const code = scalarString(obj.code)
  const sub = scalarString(obj.subCode).toUpperCase()
  const waitSecs = num(obj.waitTime)
  const queueCount = num(obj.queueCount)
  if (
    code === QUEUE_CODE ||
    sub === QUEUE_SUB_CODE ||
    sub === "CALL_COUNT_LIMIT" ||
    (queueCount > 0 && waitSecs > 0)
  ) {
    sig.detected = true
  }
  if (sig.detected) {
    const retrySecs = num(obj.retryAfterSeconds)
    if (retrySecs > 0) sig.retryAfterMs = retrySecs * 1000
    else if (waitSecs > 0 && sig.retryAfterMs <= 0) sig.retryAfterMs = waitSecs * 1000
    if (waitSecs > 0) sig.estWaitMs = Math.max(sig.estWaitMs, waitSecs * 1000)
    if (Object.prototype.hasOwnProperty.call(obj, "queueCount")) sig.depthSeen = true
    sig.queueDepth = Math.max(sig.queueDepth, Math.floor(queueCount))
    if (scalarString(obj.subCode) && !sig.subCode) sig.subCode = scalarString(obj.subCode)
    if (scalarString(obj.queueType)) sig.queueType = scalarString(obj.queueType)
    if (scalarString(obj.modelKey)) sig.modelKey = scalarString(obj.modelKey)
  }
  for (const key of ["message", "details"]) {
    const nested = jsonObjectString(obj[key])
    if (nested) walkQueueBody(nested, sig, depth + 1)
  }
}

export function queuePatienceCeiling(sig) {
  if (sig.depthSeen && sig.queueDepth >= 0 && sig.queueDepth <= SHALLOW_DEPTH) return WAIT_CEILING_SHALLOW_MS
  return WAIT_CEILING_MS
}

export function queueWorthWaiting(sig) {
  if (sig.emptyQueue) return true
  let wait = sig.estWaitMs > 0 ? sig.estWaitMs : sig.retryAfterMs
  if (wait <= 0) return true
  return wait <= queuePatienceCeiling(sig)
}

export function queueWaitForSignal(sig) {
  const cap = queuePatienceCeiling(sig) === WAIT_CEILING_SHALLOW_MS ? WAIT_CAP_SHALLOW_MS : WAIT_CAP_MS
  const d = sig.retryAfterMs > 0 ? sig.retryAfterMs : WAIT_DEFAULT_MS
  return Math.min(d, cap)
}

export function queueRetryAllowed(attempt, waitedMs, sig) {
  const wait = queueWaitForSignal(sig)
  const max = sig.emptyQueue ? FAST_ATTEMPTS : MAX_ATTEMPTS
  return attempt + 1 < max && waitedMs + wait <= TOTAL_BUDGET_MS
}

/** 每模型 pacing 簿记（跨账号共享，和源码的包级 map 一致）。 */
const fastSpent = new Map()
const slowSpent = new Map()

function ladderAvailable(map, key, windowMs, now) {
  const last = map.get(key) ?? 0
  return !last || now - last >= windowMs
}

/**
 * 是否继续等待重试。attempt 已完成的排队重试次数（首发为 0）。
 * @param {number} attempt
 * @param {number} waitedMs
 * @param {any} sig
 * @param {number} [now]
 */
export function queueRetryContinue(attempt, waitedMs, sig, now = Date.now()) {
  if (!sig?.detected || !queueRetryAllowed(attempt, waitedMs, sig) || !queueWorthWaiting(sig)) return false
  if (sig.emptyQueue && attempt === 0) {
    if (!ladderAvailable(fastSpent, sig.modelKey, FAST_WINDOW_MS, now)) return false
    fastSpent.set(sig.modelKey, now)
  }
  if (attempt === 0 && sig.depthSeen && sig.queueDepth > 0 && queueWorthWaiting(sig)) {
    if (queuePatienceCeiling(sig) !== WAIT_CEILING_SHALLOW_MS) return true
    if (!ladderAvailable(slowSpent, sig.modelKey, SLOW_WINDOW_MS, now)) return false
    slowSpent.set(sig.modelKey, now)
  }
  return true
}

export function queueLimitLine(sig) {
  const sub = sig.subCode || QUEUE_SUB_CODE
  let line = `${QUEUE_MARKER}: code=${QUEUE_CODE} subCode=${sub} 上游资源排队中（容量限制，与账号无关）`
  if (sig.modelKey) line += `，model=${sig.modelKey}`
  if (sig.queueType) line += `，队列=${sig.queueType}`
  if (sig.queueDepth > 0) line += `，排队${sig.queueDepth}人`
  if (sig.estWaitMs > 0) line += `，上游预计等待${Math.round(sig.estWaitMs / 1000)}s`
  line += " — 稍后重试或换模型；上游整体饱和时各模型都会排队，可换时段再试"
  return line
}

export function queueExhaustedNote(sig, attempts, waitedMs) {
  if (sig.emptyQueue) {
    if (attempts <= 0) {
      return `${QUEUE_HEAD_MARKER}（票据自称队列无人（queueCount=0）；同一请求的其它凭据已快速重试过，本次未再重复等待）`
    }
    return `${QUEUE_HEAD_MARKER}（票据自称队列无人（queueCount=0），已快速重试${attempts}次仍未放行）`
  }
  if (attempts <= 0) {
    if (sig.depthSeen && sig.queueDepth > 0 && queuePatienceCeiling(sig) === WAIT_CEILING_SHALLOW_MS) {
      return "（本模型近期已完整等待过一次，队列位次仍未推进；短时间内重复调用不再重复等待，请换模型或换时段）"
    }
    return `（票据要求等待超过${Math.round(queuePatienceCeiling(sig) / 1000)}s，本次未排队等待，直接返回）`
  }
  return `（已自动重试${attempts}次共${Math.round(waitedMs / 1000)}s仍排队：位次不下来的持续拒绝，不是本地故障，短时间内重复调用不会再等）`
}

export function queueExhaustedLine(sig, attempts, waitedMs) {
  return queueLimitLine(sig) + queueExhaustedNote(sig, attempts, waitedMs)
}

/** 测试用：清空 pacing 簿记。 */
export function _resetQueuePacing() {
  fastSpent.clear()
  slowSpent.clear()
}

export const _internals = { MAX_ATTEMPTS, FAST_ATTEMPTS, WAIT_CEILING_MS, WAIT_CEILING_SHALLOW_MS, WAIT_CAP_MS, WAIT_CAP_SHALLOW_MS }
