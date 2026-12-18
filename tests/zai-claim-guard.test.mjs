// 领取防风控护栏（claim-guard.mjs）：3012/3002 指数 hold + 全局 edge hold + 串行间隔。

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-claim-guard-"))

import test from "node:test"
import assert from "node:assert/strict"

import {
  checkClaimGuard,
  noteClaimOutcome,
  riskHoldMs,
  riskStrikesOf,
  resetClaimGuard,
  claimGapWaitMs,
  markAttempt,
} from "../src/providers/zcode/claim-guard.mjs"
import { checkinHook } from "../src/providers/zcode/checkin.mjs"

const AUTH = { metadata: { uid: "u-guard", jwt: "jwt-guard" } }

test("guard: riskHoldMs 30m 起翻倍，上限 6h", () => {
  assert.equal(riskHoldMs(1), 30 * 60_000)
  assert.equal(riskHoldMs(2), 60 * 60_000)
  assert.equal(riskHoldMs(3), 120 * 60_000)
  assert.equal(riskHoldMs(10), 6 * 3600_000)
})

test("guard: 3012 设置账号指数 hold + 全局 edge hold 10min", () => {
  resetClaimGuard()
  const t0 = 1_800_000_000_000
  noteClaimOutcome(AUTH, "risk_control", t0)
  const g = checkClaimGuard(AUTH, t0 + 1)
  assert.equal(g.blocked, true)
  assert.equal(g.reason, "global_edge_hold")
  assert.equal(g.until, t0 + 10 * 60_000)
  assert.equal(riskStrikesOf(AUTH), 1)

  noteClaimOutcome(AUTH, "risk_control", t0 + 11 * 60_000)
  assert.equal(riskStrikesOf(AUTH), 2)
  // 第二次 3012 也会重设全局 edge hold（10min），先看全局
  const g2 = checkClaimGuard(AUTH, t0 + 11 * 60_000 + 1)
  assert.equal(g2.blocked, true)
  assert.equal(g2.reason, "global_edge_hold")
  assert.equal(g2.until, t0 + 21 * 60_000)
  // 过了全局 hold 后，账号级指数 hold 仍是 60min（从第二次命中算起）
  const g3 = checkClaimGuard(AUTH, t0 + 21 * 60_000 + 1)
  assert.equal(g3.blocked, true)
  assert.equal(g3.reason, "risk_control")
  assert.equal(g3.until, t0 + 11 * 60_000 + 60 * 60_000)
})

test("guard: 3002 只设账号 hold，不设全局 edge hold", () => {
  resetClaimGuard()
  const t0 = 1_800_000_000_000
  noteClaimOutcome(AUTH, "rate_limited", t0)
  const g = checkClaimGuard(AUTH, t0 + 1)
  assert.equal(g.blocked, true)
  assert.equal(g.reason, "rate_limited")
  assert.equal(g.until, t0 + 30 * 60_000)
})

test("guard: 成功/已领重置 strikes", () => {
  resetClaimGuard()
  const t0 = 1_800_000_000_000
  noteClaimOutcome(AUTH, "rate_limited", t0)
  assert.equal(riskStrikesOf(AUTH), 1)
  noteClaimOutcome(AUTH, "ok", t0 + 1)
  assert.equal(riskStrikesOf(AUTH), 0)
  assert.equal(checkClaimGuard(AUTH, t0 + 2).blocked, false)
})

test("guard: 账号间串行 45s（同账号不等待）", () => {
  resetClaimGuard()
  const t0 = 1_800_000_000_000
  markAttempt(AUTH, t0)
  assert.equal(claimGapWaitMs(AUTH, t0 + 1000), 0, "同账号不等待")
  const other = { metadata: { uid: "u-other", jwt: "jwt-other" } }
  assert.equal(claimGapWaitMs(other, t0 + 1000), 44_000)
  assert.equal(claimGapWaitMs(other, t0 + 45_000), 0)
})

test("guard: checkin 在冷却期直接 failed，不发任何网络请求", async () => {
  resetClaimGuard()
  noteClaimOutcome(AUTH, "risk_control")
  let fetchCalls = 0
  const real = globalThis.fetch
  globalThis.fetch = async () => {
    fetchCalls += 1
    throw new Error("不应出网")
  }
  try {
    const out = await checkinHook()(async () => AUTH)
    assert.equal(out.outcome, "failed")
    assert.match(out.message, /风控冷却中/)
    assert.equal(fetchCalls, 0)
  } finally {
    globalThis.fetch = real
  }
})
