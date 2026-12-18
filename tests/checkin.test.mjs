// 签到 / 领取的回归测试：zcode 免费额度领取、workbuddy 每日签到、trae 每日签到。
// 全部 fake fetch / 注入假铸造器，不出网、不弹浏览器。

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-checkin-test-"))

import test, { beforeEach } from "node:test"
import assert from "node:assert/strict"

import { checkinHook as zcodeCheckin } from "../src/providers/zcode/checkin.mjs"
import { discoverPlans, claimPlan, classifyClaimCode } from "../src/providers/zcode/claim.mjs"
import { ZCODE_APP_VERSION } from "../src/providers/zcode/context.mjs"
import { usageHook as zcodeUsage } from "../src/providers/zcode/usage.mjs"
import { checkinHook as workbuddyCheckin } from "../src/providers/workbuddy/checkin.mjs"
import { checkinHook as traeCheckin } from "../src/providers/trae/checkin.mjs"
import { resetClaimGuard } from "../src/providers/zcode/claim-guard.mjs"

// 领取防风控护栏是落盘状态；每个用例前清空，避免 3012 用例的 edge hold 污染后续。
beforeEach(() => resetClaimGuard())

async function withFetch(stub, body) {
  const real = globalThis.fetch
  globalThis.fetch = stub
  try {
    return await body()
  } finally {
    globalThis.fetch = real
  }
}

const zcodeAuth = {
  access: "key-1.secret-2",
  refresh: "plan-jwt-xyz",
  metadata: { uid: "u-zcode", jwt: "plan-jwt-xyz", provider: "zai", plan: "coding-plan" },
}

// ── zcode：活动发现 ──────────────────────────────────────────────────────────

test("zcode: 版本门必须 ≥ 3.18.2（否则看不到活动）", () => {
  // 活动可见性的门槛是 3.18.2（dj 实测 3.14.0/3.16.3 恒空）；当前版本还要满足
  // 4.0.0 的空确认包软门，所以断言「≥ 3.18.2」而不是写死某个版本号。
  const [major, minor, patch] = ZCODE_APP_VERSION.split(".").map(Number)
  const atLeast = major > 3 || (major === 3 && (minor > 18 || (minor === 18 && patch >= 2)))
  assert.ok(atLeast, `版本门要求 ≥3.18.2，当前 ${ ZCODE_APP_VERSION}`)
})

test("zcode: 活动发现扫三条通道并去重", async () => {
  const seen = []
  await withFetch(
    async (url) => {
      seen.push(String(url))
      if (String(url).includes("/marketing/touch")) {
        return new Response(
          JSON.stringify({
            data: {
              banners: [
                { action: { type: "claim_zcode_plan", args: { plan_id: "zcode-v3-start-plan-1119" } } },
                { action: { type: "claim_zcode_plan", args: { plan_id: "zcode-v3-start-plan-1118" } } },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (String(url).includes("/zcode-plan/billing/preview")) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              plans: [
                { plan_id: "zcode-v3-start-plan-1119", name: "GLM-5.3-Flash 3亿", entitlements: [{ name: "GLM-5.3-Flash", grant: 300000000, unit: "tokens", effective_at: 1795100400 }] },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (String(url).includes("/client/configs")) {
        return new Response(JSON.stringify({ data: { startPlanPreview: { planId: "zcode-v3-start-plan" } } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      throw new Error(`意外请求 ${url}`)
    },
    async () => {
      const { plans } = await discoverPlans(zcodeAuth)
      const ids = plans.map((p) => p.planId).sort()
      assert.ok(ids.includes("zcode-v3-start-plan-1119"), "营销位发现的活动要在")
      assert.ok(ids.includes("zcode-v3-start-plan-1118"), "第二个营销位活动也要在")
      assert.ok(ids.includes("zcode-v3-start-plan"), "client/configs 的基础 Start Plan 要在")
      const withGrant = plans.find((p) => p.planId === "zcode-v3-start-plan-1119")
      assert.equal(withGrant.grants[0].grant, 300000000, "preview 的 grant 明细要保留")
      assert.ok(seen.some((u) => u.includes("/marketing/touch")), "扫了营销位")
      assert.ok(seen.some((u) => u.includes("/zcode-plan/billing/preview")), "扫了 preview")
      assert.ok(seen.some((u) => u.includes("/client/configs")), "扫了 configs")
    },
  )
})

// ── zcode：领取与 3007 重试 ─────────────────────────────────────────────────

test("zcode: 领取成功返回 ok + plan", async () => {
  await withFetch(
    async () =>
      new Response(JSON.stringify({ code: 0, msg: "Plan claimed successfully", data: { plan: { plan_id: "p1", entitlements: [{ grant: 300000000 }] } } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    async () => {
      const result = await claimPlan(zcodeAuth, "p1", { mintCaptcha: async () => "unused" })
      assert.equal(result.kind, "ok")
      assert.equal(result.captchaUsed, false)
    },
  )
})

test("zcode: 3007 时自动铸 param 重试一次（第二次带 captcha 头）", async () => {
  const calls = []
  await withFetch(
    async (url, init) => {
      calls.push({ url: String(url), headers: init?.headers ?? {} })
      if (calls.length === 1) {
        return new Response(JSON.stringify({ code: 3007, msg: "captcha verify failed" }), { status: 200, headers: { "content-type": "application/json" } })
      }
      return new Response(JSON.stringify({ code: 0, msg: "Plan claimed successfully", data: { plan: { plan_id: "p2" } } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    },
    async () => {
      const result = await claimPlan(zcodeAuth, "p2", { mintCaptcha: async () => "minted-param-280" })
      assert.equal(result.kind, "ok")
      assert.equal(result.captchaUsed, true)
      assert.equal(calls.length, 2, "第一次 3007，第二次带 param 重试")
      assert.equal(calls[1].headers["X-Aliyun-Captcha-Verify-Param"], "minted-param-280", "第二次必须带铸到的 param")
      assert.equal(calls[1].headers["X-Aliyun-Captcha-Verify-Region"], "cn")
      assert.equal(calls[0].headers["X-Aliyun-Captcha-Verify-Param"], undefined, "第一次不带 param")
    },
  )
})

test("zcode: 3007 且铸码失败 → 保持 captcha，不伪造成功", async () => {
  await withFetch(
    async () => new Response(JSON.stringify({ code: 3007, msg: "captcha verify failed" }), { status: 200, headers: { "content-type": "application/json" } }),
    async () => {
      const result = await claimPlan(zcodeAuth, "p3", { mintCaptcha: async () => { throw new Error("没有 Edge") } })
      assert.equal(result.kind, "captcha")
      assert.equal(result.captchaUsed, false)
      assert.match(result.message, /自动铸造失败/)
    },
  )
})

test("zcode: 业务码分类", () => {
  assert.equal(classifyClaimCode(0), "ok")
  assert.equal(classifyClaimCode(1001), "not_found")
  assert.equal(classifyClaimCode(1003), "already_claimed")
  assert.equal(classifyClaimCode(3007), "captcha")
  assert.equal(classifyClaimCode(401), "login_required")
})

// ── zcode：checkin 各 outcome ────────────────────────────────────────────────

test("zcode checkin: 发现全空 → 按日期枚举探测后仍无 → inactive", async () => {
  // 2026-11-27 之后的核心行为：三条发现通道对活动全部静默，所以 discovery 全空会走
  // 「按日期枚举 plan_id」探测（每个候选现铸码 → 这里注入假铸造器，不弹 Edge）。
  const minted = []
  await withFetch(
    async (url) => {
      // 发现通道：全部空（真实情况就是这样）
      if (String(url).includes("/marketing/touch")) return new Response(JSON.stringify({ data: { deliveries: [] } }), { status: 200, headers: { "content-type": "application/json" } })
      if (String(url).includes("/billing/preview")) return new Response("", { status: 200, headers: { "content-type": "application/json" } })
      if (String(url).includes("/client/configs")) return new Response(JSON.stringify({ data: { captcha: { sceneId: "11xygtvd", prefix: "no8xfe", region: "cn" } } }), { status: 200, headers: { "content-type": "application/json" } })
      // 所有枚举出来的 plan_id 都不存在
      if (String(url).includes("/billing/claim")) return new Response(JSON.stringify({ code: 1001, msg: "套餐不存在或已下架" }), { status: 200, headers: { "content-type": "application/json" } })
      throw new Error(`意外请求 ${url}`)
    },
    async () => {
      const out = await zcodeCheckin({ mintCaptcha: async () => { minted.push(1); return "fake-param" } })(async () => zcodeAuth)
      assert.equal(out.outcome, "inactive")
      assert.match(out.message, /按日期枚举/, "报错要说清是枚举过日期的，不是「没活动」")
      assert.ok(minted.length >= 1, "枚举时必须为每个候选现铸码")
      assert.ok(minted.length <= 4, `铸造次数必须有上限（实际 ${minted.length}）`)
    },
  )
})

test("zcode checkin: 枚举命中 → claimed（带上 plan_id 与到账额）", async () => {
  await withFetch(
    async (url) => {
      if (String(url).includes("/marketing/touch")) return new Response(JSON.stringify({ data: { deliveries: [] } }), { status: 200, headers: { "content-type": "application/json" } })
      if (String(url).includes("/billing/preview")) return new Response("", { status: 200, headers: { "content-type": "application/json" } })
      if (String(url).includes("/client/configs")) return new Response(JSON.stringify({ data: {} }), { status: 200, headers: { "content-type": "application/json" } })
      if (String(url).includes("/billing/claim")) {
        return new Response(
          JSON.stringify({ code: 0, msg: "Plan claimed successfully", data: { plan: { plan_id: "zcode-v3-start-plan-1128", entitlements: [{ grant: 300000000 }] } } }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      throw new Error(`意外请求 ${url}`)
    },
    async () => {
      const out = await zcodeCheckin({ mintCaptcha: async () => "fake-param" })(async () => zcodeAuth)
      assert.equal(out.outcome, "claimed")
      assert.equal(out.credit, 300000000)
      assert.match(out.message, /zcode-v3-start-plan-/, "要说清领的是哪个 plan_id")
    },
  )
})

test("zcode checkin: 3012 风控 → failed 且明确要求停手（不连续重试）", async () => {
  const claimCalls = []
  await withFetch(
    async (url) => {
      if (String(url).includes("/marketing/touch")) return new Response(JSON.stringify({ data: { deliveries: [] } }), { status: 200, headers: { "content-type": "application/json" } })
      if (String(url).includes("/billing/preview")) return new Response("", { status: 200, headers: { "content-type": "application/json" } })
      if (String(url).includes("/client/configs")) return new Response(JSON.stringify({ data: {} }), { status: 200, headers: { "content-type": "application/json" } })
      if (String(url).includes("/billing/claim")) {
        claimCalls.push(String(url))
        return new Response(JSON.stringify({ code: 3012, msg: "账号或者网络环境存在异常" }), { status: 200, headers: { "content-type": "application/json" } })
      }
      throw new Error(`意外请求 ${url}`)
    },
    async () => {
      const out = await zcodeCheckin({ mintCaptcha: async () => "fake-param" })(async () => zcodeAuth)
      assert.equal(out.outcome, "failed", "3012 是失败，不是 inactive")
      assert.match(out.message, /账号风控|3012/)
      assert.match(out.message, /停手/)
      assert.equal(claimCalls.length, 1, "撞 3012 后必须立刻停手，绝不能继续试下一个 plan_id")
    },
  )
})

test("zcode checkin: 刚领到 → claimed + credit", async () => {
  await withFetch(
    async (url) => {
      if (String(url).includes("/marketing/touch")) {
        return new Response(JSON.stringify({ data: { banners: [{ action: { type: "claim_zcode_plan", args: { plan_id: "p-win" } } }] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      if (String(url).includes("/zcode-plan/billing/claim")) {
        return new Response(JSON.stringify({ code: 0, msg: "Plan claimed successfully", data: { plan: { plan_id: "p-win", entitlements: [{ grant: 300000000 }] } } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200, headers: { "content-type": "application/json" } })
    },
    async () => {
      const out = await zcodeCheckin()(async () => zcodeAuth)
      assert.equal(out.outcome, "claimed")
      assert.equal(out.credit, 300000000)
      assert.match(out.message, /领取成功/)
    },
  )
})

test("zcode checkin: 全部已领 → done", async () => {
  await withFetch(
    async (url) => {
      if (String(url).includes("/marketing/touch")) {
        return new Response(JSON.stringify({ data: { banners: [{ action: { type: "claim_zcode_plan", args: { plan_id: "p-old" } } }] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      if (String(url).includes("/zcode-plan/billing/claim")) {
        return new Response(JSON.stringify({ code: 1003, msg: "already claimed" }), { status: 200, headers: { "content-type": "application/json" } })
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200, headers: { "content-type": "application/json" } })
    },
    async () => {
      const out = await zcodeCheckin()(async () => zcodeAuth)
      assert.equal(out.outcome, "done")
    },
  )
})

// ── zcode：余额回退（额度延迟生效） ──────────────────────────────────────────

test("zcode usage: balances 空时回退到 entitlements.grant_units（待生效）", async () => {
  await withFetch(
    async () =>
      new Response(
        JSON.stringify({
          code: 0,
          data: {
            balances: [],
            entitlements: [{ show_name: "GLM-5.3-Flash", grant_units: 300000000, period: "one_time", effective_at: 1795100400 }],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    async () => {
      const out = await zcodeUsage()(async () => zcodeAuth)
      const pending = out.windows.find((w) => w.name === "待生效额度")
      assert.ok(pending, "要有待生效窗口")
      assert.match(pending.display, /300,000,000/)
      const usable = out.windows.find((w) => w.name === "可用额度")
      assert.equal(usable.balance, 0, "生效前可用余额是 0，不是误判没领到")
    },
  )
})

// ── workbuddy：每日签到 ──────────────────────────────────────────────────────

const wbAuth = { access: "wb-token", metadata: { uid: "u-wb", region: "cn", domain: "copilot.tencent.com" } }
const wbGlobal = { access: "wb-token", metadata: { uid: "u-g", region: "global", domain: "workbuddy.ai" } }

test("workbuddy checkin: global → ineligible", async () => {
  const out = await workbuddyCheckin()(async () => wbGlobal)
  assert.equal(out.outcome, "ineligible")
})

test("workbuddy checkin: 今天已签 → done", async () => {
  await withFetch(
    async () => new Response(JSON.stringify({ code: 0, data: { active: true, today_checked_in: true, streak_days: 5, today_credit: 100 } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
    async () => {
      const out = await workbuddyCheckin()(async () => wbAuth)
      assert.equal(out.outcome, "done")
      assert.equal(out.streak, 5)
      assert.equal(out.credit, 100)
    },
  )
})

test("workbuddy checkin: 活动未开 → inactive", async () => {
  await withFetch(
    async () => new Response(JSON.stringify({ code: 0, data: { active: false } }), { status: 200, headers: { "content-type": "application/json" } }),
    async () => {
      const out = await workbuddyCheckin()(async () => wbAuth)
      assert.equal(out.outcome, "inactive")
    },
  )
})

test("workbuddy checkin: 未签则签，成功 → claimed + credit + streak", async () => {
  const calls = []
  await withFetch(
    async (url) => {
      calls.push(String(url))
      if (String(url).includes("checkin-activity-status") || String(url).includes("checkin-status")) {
        return new Response(JSON.stringify({ code: 0, data: { active: true, today_checked_in: false, streak_days: 2, daily_credit: 100 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      if (String(url).includes("daily-checkin")) {
        return new Response(JSON.stringify({ code: 0, data: { today_credit: 100, streak_days: 3 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      throw new Error(`意外请求 ${url}`)
    },
    async () => {
      const out = await workbuddyCheckin()(async () => wbAuth)
      assert.equal(out.outcome, "claimed")
      assert.equal(out.credit, 100)
      assert.equal(out.streak, 3)
      assert.ok(calls.some((u) => u.includes("daily-checkin")), "真的调用了签到端点")
    },
  )
})

test("workbuddy checkin: 业务软失败（已签）→ done 而非 failed", async () => {
  await withFetch(
    async (url) => {
      if (String(url).includes("daily-checkin")) {
        return new Response(JSON.stringify({ code: 1001, msg: "今日已签到" }), { status: 200, headers: { "content-type": "application/json" } })
      }
      return new Response(JSON.stringify({ code: 0, data: { active: true, today_checked_in: false } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    },
    async () => {
      const out = await workbuddyCheckin()(async () => wbAuth)
      assert.equal(out.outcome, "done")
    },
  )
})

// ── trae：每日签到 ───────────────────────────────────────────────────────────

const traeAuth = { access: "trae-token", metadata: { uid: "u-trae", variant: "cn", deviceId: "dev-1" } }
const traeSolo = { access: "trae-token", metadata: { uid: "u-solo", variant: "solo", deviceId: "dev-2" } }
const traeIntl = { access: "trae-token", metadata: { uid: "u-intl", variant: "intl" } }

test("trae checkin: intl → inactive", async () => {
  const out = await traeCheckin()(async () => traeIntl)
  assert.equal(out.outcome, "inactive")
})

test("trae checkin: 已签 → done", async () => {
  await withFetch(
    async () => new Response(JSON.stringify({ code: 0, enable: true, checked_in: true, credits: 150, extra_credits: 50 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
    async () => {
      const out = await traeCheckin()(async () => traeAuth)
      assert.equal(out.outcome, "done")
      assert.equal(out.credit, 200, "credits + extra_credits = 到账总额")
    },
  )
})

test("trae checkin: 未开启 → inactive", async () => {
  await withFetch(
    async () => new Response(JSON.stringify({ code: 0, enable: false, checked_in: false }), { status: 200, headers: { "content-type": "application/json" } }),
    async () => {
      const out = await traeCheckin()(async () => traeAuth)
      assert.equal(out.outcome, "inactive")
    },
  )
})

test("trae checkin: 未签则签 + 回查确认 → claimed + credit", async () => {
  const calls = []
  await withFetch(
    async (url) => {
      calls.push(String(url))
      if (String(url).includes("/claim")) {
        return new Response(JSON.stringify({ code: 0 }), { status: 200, headers: { "content-type": "application/json" } })
      }
      // status：第一次未签，第二次（回查）已签
      const statusCalls = calls.filter((u) => u.includes("/status")).length
      if (statusCalls <= 1) {
        return new Response(JSON.stringify({ code: 0, enable: true, checked_in: false, did_checked_in: false, credits: 150, extra_credits: 50 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      return new Response(JSON.stringify({ code: 0, enable: true, checked_in: true, credits: 150, extra_credits: 50 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    },
    async () => {
      const out = await traeCheckin()(async () => traeAuth)
      assert.equal(out.outcome, "claimed")
      assert.equal(out.credit, 200)
      assert.ok(calls.some((u) => u.includes("/claim")), "真的调用了 claim")
      assert.ok(calls.filter((u) => u.includes("/status")).length >= 2, "签到后回查了 status 确认")
    },
  )
})

test("trae checkin: solo 谱系首发 req_source=2", async () => {
  const bodies = []
  await withFetch(
    async (url, init) => {
      bodies.push(String(init?.body ?? ""))
      if (String(url).includes("/claim")) {
        return new Response(JSON.stringify({ code: 0 }), { status: 200, headers: { "content-type": "application/json" } })
      }
      const statusCalls = bodies.length
      return new Response(
        JSON.stringify({ code: 0, enable: true, checked_in: statusCalls > 2, did_checked_in: false, credits: 100, extra_credits: 0 }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    },
    async () => {
      await traeCheckin()(async () => traeSolo)
      assert.equal(bodies[0], '{"req_source":2}', "solo 谱系首发必须是 req_source=2")
    },
  )
})
