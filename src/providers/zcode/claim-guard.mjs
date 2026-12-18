// 领取防风控护栏（claim_scheduler.go 的 2026-12-16 硬化，移植到 magpie）。
//
// 3012 / 3002 是账号风控/频率限制，连续重试会把冷却期翻倍拉长（实测：重试无效，
// 隔 45/20/10 秒均仍 3012）。源码的做法：
//   · 3012 → 账号 exponential hold（30m × 2^(strikes-1)，上限 6h）+ 全局 edge hold 10min
//   · 3002 → 账号 exponential hold
//   · 账号间串行 45s 间隔（同 IP 连续领多个账号是 3012 的诱因）
//   · 成功/已领 → 清零 strikes
// magpie 的 checkin 由宿主按天/手动触发，这里把护栏状态落盘（跨调用持久），
// 在发现/领取前先检查，命中 hold 直接拒绝并不发任何请求。

import { createHash } from "node:crypto"
import { join } from "node:path"
import { cacheDir, readJson, writeJsonAtomic } from "../../core/store.mjs"

const FILE = "cpa-zai-claim-guard.json"
const EDGE_HOLD_MS = 10 * 60_000
const RISK_HOLD_BASE_MS = 30 * 60_000
const RISK_HOLD_CAP_MS = 6 * 3600_000
const ACCOUNT_GAP_MS = 45_000

function guardPath() {
  return join(cacheDir(), FILE)
}

function emptyState() {
  return { edgeHoldUntil: 0, accounts: {}, lastAttemptAt: 0, lastAttemptUid: "" }
}

function load() {
  const v = readJson(guardPath(), emptyState())
  if (!v || typeof v !== "object") return emptyState()
  return {
    edgeHoldUntil: Number(v.edgeHoldUntil ?? 0) || 0,
    accounts: v.accounts && typeof v.accounts === "object" ? v.accounts : {},
    lastAttemptAt: Number(v.lastAttemptAt ?? 0) || 0,
    lastAttemptUid: String(v.lastAttemptUid ?? ""),
  }
}

function save(state) {
  try {
    writeJsonAtomic(guardPath(), state)
  } catch {
    /* 护栏落盘失败不应打断领取 */
  }
}

function uidKey(auth) {
  const uid = String(auth?.metadata?.uid ?? auth?.uid ?? "").trim()
  if (uid) return uid
  const jwt = String(auth?.metadata?.jwt ?? auth?.refresh ?? "").trim()
  return jwt ? `jwt:${createHash("sha1").update(jwt).digest("hex").slice(0, 16)}` : "anon"
}

export function riskHoldMs(strikes) {
  if (strikes < 1) strikes = 1
  let hold = RISK_HOLD_BASE_MS
  for (let i = 1; i < strikes; i += 1) {
    hold *= 2
    if (hold >= RISK_HOLD_CAP_MS) return RISK_HOLD_CAP_MS
  }
  return Math.min(hold, RISK_HOLD_CAP_MS)
}

/** 读取当前账号/全局是否在冷却中。 */
export function checkClaimGuard(auth, now = Date.now()) {
  const state = load()
  const key = uidKey(auth)
  const acct = state.accounts[key]
  if (state.edgeHoldUntil > now) {
    return { blocked: true, until: state.edgeHoldUntil, reason: "global_edge_hold" }
  }
  if (acct && Number(acct.holdUntil ?? 0) > now) {
    return { blocked: true, until: Number(acct.holdUntil), reason: acct.kind || "hold" }
  }
  return { blocked: false }
}

/** 账号间串行间隔（源码 claimAccountGapBase = 45s）；返回还需等待的毫秒数。 */
export function claimGapWaitMs(auth, now = Date.now()) {
  const state = load()
  const key = uidKey(auth)
  if (state.lastAttemptUid === key) return 0
  const gap = state.lastAttemptAt ? Math.min(ACCOUNT_GAP_MS, ACCOUNT_GAP_MS - (now - state.lastAttemptAt)) : 0
  return gap > 0 ? gap : 0
}

export function markAttempt(auth, now = Date.now()) {
  const state = load()
  state.lastAttemptAt = now
  state.lastAttemptUid = uidKey(auth)
  save(state)
}

/**
 * 把一次领取结果折进护栏状态。
 * @param {any} auth
 * @param {string} kind 结果类别（ok/already_claimed/rate_limited/risk_control/captcha/login_required/quota_exhausted）
 */
export function noteClaimOutcome(auth, kind, now = Date.now()) {
  const state = load()
  const key = uidKey(auth)
  const prev = state.accounts[key] ?? { strikes: 0, holdUntil: 0, kind: "" }
  const acct = { strikes: Number(prev.strikes ?? 0), holdUntil: Number(prev.holdUntil ?? 0), kind: String(prev.kind ?? "") }

  if (kind === "ok" || kind === "already_claimed") {
    // 干净结果重置风险阶梯
    acct.strikes = 0
    acct.holdUntil = 0
    acct.kind = ""
  } else if (kind === "quota_exhausted") {
    acct.holdUntil = now + 3600_000
    acct.kind = kind
  } else if (kind === "rate_limited" || kind === "risk_control") {
    acct.strikes += 1
    acct.holdUntil = now + riskHoldMs(acct.strikes)
    acct.kind = kind
    if (kind === "risk_control") state.edgeHoldUntil = now + EDGE_HOLD_MS
  } else if (kind === "captcha") {
    acct.holdUntil = now + 10 * 60_000
    acct.kind = kind
  } else if (kind === "login_required") {
    acct.holdUntil = now + 30 * 60_000
    acct.kind = kind
  }
  state.accounts[key] = acct
  save(state)
}

/** 当前 strikes（展示/调试用）。 */
export function riskStrikesOf(auth) {
  const state = load()
  return Number(state.accounts[uidKey(auth)]?.strikes ?? 0)
}

export function resetClaimGuard() {
  save(emptyState())
}

export const _internals = { EDGE_HOLD_MS, RISK_HOLD_BASE_MS, RISK_HOLD_CAP_MS, ACCOUNT_GAP_MS }
