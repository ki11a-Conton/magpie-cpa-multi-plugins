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

export function noteClaimOutcome(auth, kind, now = Date.now()) {
  const state = load()
  const key = uidKey(auth)
  const prev = state.accounts[key] ?? { strikes: 0, holdUntil: 0, kind: "" }
  const acct = { strikes: Number(prev.strikes ?? 0), holdUntil: Number(prev.holdUntil ?? 0), kind: String(prev.kind ?? "") }

  if (kind === "ok" || kind === "already_claimed") {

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

export function riskStrikesOf(auth) {
  const state = load()
  return Number(state.accounts[uidKey(auth)]?.strikes ?? 0)
}

export function resetClaimGuard() {
  save(emptyState())
}
