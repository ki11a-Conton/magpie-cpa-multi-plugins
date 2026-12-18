// 按日期枚举探测的回归 —— 对齐 dj 的 zcode-claim-notes.md §10（2026-11-27 那期）。
//
// 最重要的一课：三条发现通道对活动**全部静默**（3.17.2/3.18.2/3.19.1/4.0.0 全空），
// 活动只挂客户端 banner。所以 discovery 全空 ≠ 没活动，必须按日期枚举 plan_id：
//   zcode-v3-start-plan-MMdd / -wk-MMdd（wk- 时有时无，三期三种写法）

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-probe-test-"))

import test from "node:test"
import assert from "node:assert/strict"

import {
  candidatePlanIds,
  probeClaim,
  readCaptchaConfig,
  claimOnce,
  claimPlan,
  classifyClaimCode,
  mintWithRetry,
} from "../src/providers/zcode/claim.mjs"
import { deviceMidFor } from "../src/providers/zcode/usage.mjs"

const auth = {
  access: "key-1.secret-2",
  refresh: "plan-jwt",
  metadata: { uid: "u-probe", jwt: "plan-jwt", provider: "zai", plan: "coding-plan" },
}

async function withFetch(stub, body) {
  const real = globalThis.fetch
  globalThis.fetch = stub
  try {
    return await body()
  } finally {
    globalThis.fetch = real
  }
}

const jsonRes = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })

// ── 候选生成 ────────────────────────────────────────────────────────────────

test("probe: 候选是今天 ±N 天 × 两种写法（不带 wk- 优先）", () => {
  const ids = candidatePlanIds({ probeDays: 1, now: new Date("2026-11-28T12:00:00+08:00") })
  assert.deepEqual(ids, [
    "zcode-v3-start-plan-1128",
    "zcode-v3-start-plan-wk-1128",
    "zcode-v3-start-plan-1129",
    "zcode-v3-start-plan-wk-1129",
    "zcode-v3-start-plan-1127",
    "zcode-v3-start-plan-wk-1127",
  ])
})

test("probe: probeDays=0 只试今天两种写法", () => {
  const ids = candidatePlanIds({ probeDays: 0, now: new Date("2026-11-28T12:00:00+08:00") })
  assert.deepEqual(ids, ["zcode-v3-start-plan-1128", "zcode-v3-start-plan-wk-1128"])
})

test("probe: 日期按北京时间算（UTC 20:00 = 北京次日 04:00）", () => {
  // 2026-11-28T20:00Z → 北京时间 11-29 04:00，候选必须是 1129
  const ids = candidatePlanIds({ probeDays: 0, now: new Date("2026-11-28T20:00:00Z") })
  assert.equal(ids[0], "zcode-v3-start-plan-1129")
})

test("probe: 跨月边界正确（11-30 + 1 天 = 1201）", () => {
  const ids = candidatePlanIds({ probeDays: 1, now: new Date("2026-11-30T12:00:00+08:00") })
  assert.ok(ids.includes("zcode-v3-start-plan-1201"), `实际：${ids.join(", ")}`)
})

// ── 探测行为 ────────────────────────────────────────────────────────────────

test("probe: 全部 1001 → not_found，且铸造次数守住上限", async () => {
  let mintCount = 0
  await withFetch(
    async () => jsonRes({ code: 1001, msg: "套餐不存在或已下架" }),
    async () => {
      const out = await probeClaim(auth, {
        probeDays: 1,
        maxMints: 3,
        captchaConfig: { sceneId: "11xygtvd", prefix: "no8xfe", region: "cn" },
        mintCaptcha: async () => {
          mintCount += 1
          return `param-${mintCount}`
        },
      })
      assert.equal(out.kind, "not_found")
      assert.equal(mintCount, 3, "铸造次数必须等于上限 3")
      assert.equal(out.tried.length, 3)
    },
  )
})

test("probe: 命中 code=0 → 立刻 stop（不再试下一个候选）", async () => {
  let claimCount = 0
  await withFetch(
    async () =>
      jsonRes({
        code: 0,
        msg: "Plan claimed successfully",
        data: { plan: { plan_id: "zcode-v3-start-plan-1128", entitlements: [{ grant: 300000000 }] } },
      }),
    async () => {
      const out = await probeClaim(auth, {
        probeDays: 1,
        maxMints: 4,
        now: new Date("2026-11-28T12:00:00+08:00"),
        captchaConfig: { sceneId: "11xygtvd", prefix: "no8xfe", region: "cn" },
        mintCaptcha: async () => {
          claimCount += 1
          return "p"
        },
      })
      assert.equal(out.kind, "ok")
      assert.equal(claimCount, 1, "第一个候选成功就必须停手")
      assert.equal(out.planId, "zcode-v3-start-plan-1128")
    },
  )
})

test("probe: 撞 3012 风控 → 立刻停手（只铸一次码、只领一次）", async () => {
  let mints = 0
  let claims = 0
  await withFetch(
    async () => {
      claims += 1
      return jsonRes({ code: 3012, msg: "账号或者网络环境存在异常" })
    },
    async () => {
      const out = await probeClaim(auth, {
        probeDays: 2,
        maxMints: 10, // 上限很大也不许继续
        captchaConfig: { sceneId: "11xygtvd", prefix: "no8xfe", region: "cn" },
        mintCaptcha: async () => {
          mints += 1
          return "p"
        },
      })
      assert.equal(out.kind, "risk_control")
      assert.equal(mints, 1, "3012 之后绝不能再铸码重试")
      assert.equal(claims, 1, "3012 之后绝不能再发起领取")
    },
  )
})

test("probe: 已领过（1003）→ already_claimed 并停手", async () => {
  let claims = 0
  await withFetch(
    async () => {
      claims += 1
      return jsonRes({ code: 1003, msg: "你已领取过该套餐" })
    },
    async () => {
      const out = await probeClaim(auth, {
        probeDays: 1,
        maxMints: 4,
        captchaConfig: { sceneId: "11xygtvd", prefix: "no8xfe", region: "cn" },
        mintCaptcha: async () => "p",
      })
      assert.equal(out.kind, "already_claimed")
      assert.equal(claims, 1)
    },
  )
})

test("probe: 1001 之后遇到 code=0 的候选（先错后对）", async () => {
  let n = 0
  await withFetch(
    async () => {
      n += 1
      return n === 1 ? jsonRes({ code: 1001, msg: "不存在" }) : jsonRes({ code: 0, msg: "ok", data: { plan: { plan_id: "p2" } } })
    },
    async () => {
      const out = await probeClaim(auth, {
        probeDays: 1,
        maxMints: 4,
        captchaConfig: { sceneId: "11xygtvd", prefix: "no8xfe", region: "cn" },
        mintCaptcha: async () => "p",
      })
      assert.equal(out.kind, "ok")
      assert.equal(out.tried.length, 2)
      assert.equal(out.tried[0].kind, "not_found")
      assert.equal(out.tried[1].kind, "ok")
    },
  )
})

test("probe: 铸造失败 → captcha（不伪造成功）", async () => {
  await withFetch(
    async () => jsonRes({ code: 0 }),
    async () => {
      const out = await probeClaim(auth, {
        probeDays: 1,
        captchaConfig: { sceneId: "11xygtvd", prefix: "no8xfe", region: "cn" },
        mintCaptcha: async () => {
          throw new Error("没有 Edge")
        },
      })
      assert.equal(out.kind, "captcha")
      assert.match(out.message, /自动铸造失败/)
      assert.equal(out.mints, 0)
    },
  )
})

// ── 验证码配置动态读取 ──────────────────────────────────────────────────────

test("probe: 从 client/configs.captcha 读动态配置", async () => {
  await withFetch(
    async () => jsonRes({ data: { configs: { captcha: { sceneId: "scene-x", prefix: "prefix-x", region: "sg" } } } }),
    async () => {
      const cfg = await readCaptchaConfig(auth)
      assert.equal(cfg.sceneId, "scene-x")
      assert.equal(cfg.prefix, "prefix-x")
      assert.equal(cfg.region, "sg")
      assert.equal(cfg.source, "configs")
    },
  )
})

test("probe: 配置不完整（官方要求三值皆非空）→ 退回内置兜底", async () => {
  await withFetch(
    async () => jsonRes({ data: { configs: { captcha: { sceneId: "scene-x", prefix: "", region: "cn" } } } }),
    async () => {
      const cfg = await readCaptchaConfig(auth)
      assert.equal(cfg.source, "fallback")
      assert.equal(cfg.sceneId, "11xygtvd")
      assert.equal(cfg.prefix, "no8xfe")
      assert.equal(cfg.region, "cn")
    },
  )
})

// ── 请求头与错误码 ──────────────────────────────────────────────────────────

test("probe: 领取头带稳定的 X-Device-Mid（2026-12-18 实测缺它回 3001）", async () => {
  const seen = []
  await withFetch(
    async (url, init) => {
      seen.push(init?.headers ?? {})
      return jsonRes({ code: 0, msg: "ok" })
    },
    async () => {
      await claimOnce(auth, "p1", { captchaParam: "cap-1", region: "cn" })
    },
  )
  const h = seen[0]
  // 2026-12-18 21:00 实测：不带 → 3001 Invalid request parameters；
  // 带上（由 uid 稳定派生）→ HTTP 200 code=0 领取成功。
  assert.equal(h["X-Device-Mid"], deviceMidFor(auth.metadata.uid))
  assert.equal(h["X-Aliyun-Captcha-Verify-Param"], "cap-1")
  assert.equal(h["X-Aliyun-Captcha-Verify-Region"], "cn")
  assert.match(String(h["X-ZCode-App-Version"]), /^\d+\.\d+\.\d+$/)
  assert.ok(h["X-Platform"], "X-Platform 必须有")
})

test("claim: 带验证码仍回 3007 会重铸新码再试（最多 3 轮）", async () => {
  let claimCalls = 0
  let mintCalls = 0
  const seenParams = []
  // 第一次无码 → 3007；第二次带码 → 3007（码被拒）；第三次带新码 → success
  await withFetch(
    async (url, init) => {
      claimCalls++
      const p = init?.headers?.["X-Aliyun-Captcha-Verify-Param"]
      if (p) seenParams.push(p)
      if (claimCalls <= 2) return jsonRes({ code: 3007, msg: "Captcha verification failed. Please try again." })
      return jsonRes({ code: 0, msg: "Plan claimed successfully", data: { plan: { plan_id: "p2" } } })
    },
    async () => {
      const out = await claimPlan(auth, "p2", {
        mintCaptcha: async () => {
          mintCalls++
          return `param-${mintCalls}`
        },
      })
      assert.equal(out.kind, "ok")
      assert.equal(out.captchaUsed, true)
      assert.equal(claimCalls, 3, "无码 + 旧码 + 新码 共三次 claim")
      assert.deepEqual(seenParams, ["param-1", "param-2"], "第二次应换新铸的码")
    },
  )
})

test("probe: 错误码全表映射（notes §10.7）", () => {
  assert.equal(classifyClaimCode(0), "ok")
  assert.equal(classifyClaimCode(1001), "not_found")
  assert.equal(classifyClaimCode(1003), "already_claimed")
  assert.equal(classifyClaimCode(1004), "ineligible")
  assert.equal(classifyClaimCode(1005), "quota_exhausted")
  assert.equal(classifyClaimCode(3002), "rate_limited")
  assert.equal(classifyClaimCode(3007), "captcha")
  assert.equal(classifyClaimCode(3012), "risk_control")
})

test("claim: sdk-load-failed（Edge 加载阿里云 SDK 瞬断）会重试一次", async () => {
  let calls = 0
  const param = await mintWithRetry(async () => {
    calls++
    if (calls === 1) throw new Error("验证码铸造失败：sdk-load-failed（需要可见窗口；阿里云可能识别了自动化环境）")
    return "param-ok"
  }, 2)
  assert.equal(param, "param-ok")
  assert.equal(calls, 2, "第一次失败后应重开 Edge 重试")
})

test("claim: 真正的验证码失败（sdk-fail）不重试，避免白弹窗", async () => {
  let calls = 0
  await assert.rejects(
    () =>
      mintWithRetry(async () => {
        calls++
        throw new Error("验证码铸造失败：sdk-fail")
      }, 2),
    /sdk-fail/,
  )
  assert.equal(calls, 1)
})
