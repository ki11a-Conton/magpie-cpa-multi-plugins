// trae：错误分流 + 续期 + 额度 + 目录过滤（假 fetch，不出网）。

// 测试不许污染用户机器：模型快照等落盘数据全部进临时目录（并发跑多个测试文件时
// 也不会互相踩同一个 ~/.cache/magpie 文件）。
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-test-"))
import test from "node:test"
import assert from "node:assert/strict"

import { traePlugin } from "../src/providers/trae/index.mjs"
import { parseCnModels } from "../src/providers/trae/models.mjs"
import { clearUsageCache, summarize } from "../src/providers/trae/usage.mjs"
import { frameResponse, responseForUpstream } from "../src/providers/trae/errors.mjs"

const CN_AUTH = {
  access: "AT1",
  refresh: "RT1",
  expires: Date.now() + 3600_000,
  metadata: {
    uid: "u-1",
    variant: "cn",
    domain: "trae.cn",
    apiHost: "https://api.trae.cn",
    deviceId: "1234567890123456",
    machineId: "m1",
  },
}

function installFetch(handler) {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    const call = { url, init: init ?? {} }
    calls.push(call)
    return handler(call)
  }
  return { calls, restore: () => (globalThis.fetch = original) }
}

async function chat(auth = CN_AUTH, body = { model: "glm-5.2", messages: [{ role: "user", content: "hi" }] }) {
  const hooks = await traePlugin()({})
  const loader = await hooks.auth.loader(async () => auth)
  return loader.fetch(`${loader.baseURL}/chat/completions`, { method: "POST", body: JSON.stringify(body) })
}

test("trae: 401 → 401 登录失效（只死这个账号）", async () => {
  const fake = installFetch(() => new Response('{"code":1001,"msg":"token invalid"}', { status: 401 }))
  try {
    const res = await chat()
    assert.equal(res.status, 401)
    assert.equal((await res.json()).error.code, "sign_in_expired")
  } finally {
    fake.restore()
  }
})

test("trae: 413 / 过大文案 → 400 请求级（账号不受罚）", async () => {
  for (const [status, body] of [
    [413, "request entity too large"],
    [400, '{"code":4001,"msg":"prompt is too long: context window exceeded"}'],
  ]) {
    const fake = installFetch(() => new Response(body, { status }))
    try {
      const res = await chat()
      assert.equal(res.status, 400, `status=${status} 应归请求级`)
      assert.equal((await res.json()).error.code, "input_too_large")
    } finally {
      fake.restore()
    }
  }
})

test("trae: 5xx 本地重试一次，仍失败给 503 + X-Upstream-Status", async () => {
  const fake = installFetch(() => new Response("upstream boom", { status: 500 }))
  try {
    const res = await chat()
    assert.equal(res.status, 503)
    assert.equal(res.headers.get("x-upstream-status"), "500")
    assert.equal(fake.calls.length, 2, "一次重试（共两次上游调用）")
  } finally {
    fake.restore()
  }
})

test("trae: 流内 4001（首段正文之前）→ 404 模型级，不是「成功空回答」", async () => {
  const body = [
    "event:metadata",
    'data:{"session_id":"s1"}',
    "",
    "event:error",
    'data:{"code":4001,"message":"We\\u0027re sorry, the param is invalid."}',
    "",
  ].join("\n")
  const fake = installFetch(() => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }))
  try {
    const res = await chat(CN_AUTH, { model: "glm-5.2", stream: true, messages: [{ role: "user", content: "hi" }] })
    assert.equal(res.status, 404)
    const json = await res.json()
    assert.equal(json.error.type, "model_error")
    assert.equal(json.error.code, "model_unavailable")
  } finally {
    fake.restore()
  }
})

test("trae: 流内 1005 / 4008（套餐额度）→ 402", async () => {
  for (const code of [1005, 4008]) {
    const body = `event:error\ndata:{"code":${code},"message":"Your requests have exceeded the quota"}\n\n`
    const fake = installFetch(() => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }))
    try {
      const res = await chat(CN_AUTH, { model: "glm-5.2", stream: true, messages: [{ role: "user", content: "hi" }] })
      assert.equal(res.status, 402, `code=${code} 应是账号级 402`)
      assert.equal((await res.json()).error.code, "plan_quota_exhausted")
    } finally {
      fake.restore()
    }
  }
})

test("trae: 上游 200 但没有正文 → 400 empty_stream（v5 回合干净结束）", async () => {
  const fake = installFetch(
    () => new Response('event:metadata\ndata:{"session_id":"s"}\n\nevent:request_completion\ndata:{"status":"completed","finish_reason":"stop"}\n\n', {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    }),
  )
  try {
    const res = await chat(CN_AUTH, { model: "glm-5.2", stream: true, messages: [{ role: "user", content: "hi" }] })
    assert.equal(res.status, 400)
    assert.equal((await res.json()).error.code, "empty_stream")
  } finally {
    fake.restore()
  }
})

test("trae: v5 流在回合结束前断开 → stream_error（不静默成空回答）", async () => {
  const fake = installFetch(
    () => new Response('event:output_text_delta\ndata:{"delta":"半句"}\n\n', {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    }),
  )
  try {
    const res = await chat(CN_AUTH, { model: "glm-5.2", stream: true, messages: [{ role: "user", content: "hi" }] })
    const text = await res.text()
    assert.match(text, /回合结束前断开|stream_error/)
  } finally {
    fake.restore()
  }
})

test("trae: refresh 用 ExchangeToken 的 refresh 分支，metadata 合并（设备身份不能丢）", async () => {
  const fake = installFetch((call) => {
    assert.ok(call.url.includes("/trae/api/v3/oauth/ExchangeToken"), `续期应打 ExchangeToken，实际 ${call.url}`)
    const sent = JSON.parse(call.init.body)
    assert.equal(sent.ClientID, "ono9krqynydwx5")
    assert.equal(sent.RefreshToken, "RT1")
    assert.equal(sent.ClientSecret, "-")
    return new Response(
      JSON.stringify({ Result: { Token: "AT2", RefreshToken: "RT2", TokenExpireDuration: 7200 } }),
      { status: 200 },
    )
  })
  try {
    const hooks = await traePlugin()({})
    const patch = await hooks.auth.refresh({ ...CN_AUTH, metadata: { ...CN_AUTH.metadata } })
    assert.equal(patch.access, "AT2")
    assert.equal(patch.refresh, "RT2")
    assert.equal(patch.metadata.deviceId, "1234567890123456", "设备身份必须随续期保留")
    assert.equal(patch.metadata.variant, "cn")
    assert.ok(patch.expires > Date.now())
  } finally {
    fake.restore()
  }
})

test("trae: refresh 被 4xx 拒绝 → signIn: expired", async () => {
  const fake = installFetch(() => new Response('{"code":20405,"msg":"invalid refresh token"}', { status: 401 }))
  try {
    const hooks = await traePlugin()({})
    await assert.rejects(
      () => hooks.auth.refresh({ ...CN_AUTH, metadata: { ...CN_AUTH.metadata, uid: "u-9" } }),
      (err) => err.signIn === "expired",
    )
  } finally {
    fake.restore()
  }
})

test("trae: 没有 refresh token 时不续期（返回 undefined）", async () => {
  const hooks = await traePlugin()({})
  assert.equal(await hooks.auth.refresh({ access: "AT1", metadata: {} }), undefined)
})

test("trae: usage 把积分池算成带 used 的窗口（可见性过滤生效）", async () => {
  clearUsageCache()
  const payload = {
    is_credits_billing: true,
    user_entitlement_pack_list: [
      {
        entitlement_base_info: { product_type: 1, quota: { credits_limit: 1000, premium_model_fast_request_limit: 100 } },
        usage: { credits_amount: 400, premium_model_fast_amount: 30 },
      },
      {
        entitlement_base_info: { product_type: 1, quota: { credits_limit: 500 }, is_hide: false },
        usage: { credits_amount: 100 },
      },
      // 不可见：promo / hidden / cancelled
      { entitlement_base_info: { product_type: 3, quota: { credits_limit: 99999 } }, usage: { credits_amount: 0 } },
      { entitlement_base_info: { product_type: 1, is_hide: true, quota: { credits_limit: 99999 } }, usage: {} },
      { entitlement_base_info: { product_type: 1, status: 3, quota: { credits_limit: 99999 } }, usage: {} },
    ],
  }
  const fake = installFetch((call) => {
    assert.ok(call.url.endsWith("/trae/api/v2/pay/ide_user_ent_usage"))
    assert.equal(call.init.headers.authorization, "Cloud-IDE-JWT AT1")
    assert.equal(call.init.headers["x-device-id"], "1234567890123456")
    assert.deepEqual(JSON.parse(call.init.body), { require_usage: true, req_source: 0 })
    return new Response(JSON.stringify(payload), { status: 200 })
  })
  try {
    const hooks = await traePlugin()({})
    const got = await hooks.auth.usage(async () => CN_AUTH)
    assert.equal(got.plan, "Trae 积分")
    const credits = got.windows.find((w) => w.name === "积分池")
    assert.ok(credits, "必须有积分池窗口")
    assert.equal(credits.limit, 1500)
    assert.equal(credits.amount, 500)
    assert.equal(credits.used, 33.33)
    const fast = got.windows.find((w) => w.name === "快请求")
    assert.equal(fast.limit, 100)
    assert.equal(fast.amount, 30)
  } finally {
    fake.restore()
    clearUsageCache()
  }
})

test("trae: 积分不限量（limit=-1）时不造占比窗口，只给说明", async () => {
  clearUsageCache()
  const payload = {
    user_entitlement_pack_list: [
      { entitlement_base_info: { product_type: 1, quota: { credits_limit: -1 } }, usage: { credits_amount: 10 } },
    ],
  }
  const fake = installFetch(() => new Response(JSON.stringify(payload), { status: 200 }))
  try {
    const hooks = await traePlugin()({})
    const got = await hooks.auth.usage(async () => CN_AUTH)
    assert.deepEqual(got.windows, [])
    assert.match(got.error, /不限量/)
  } finally {
    fake.restore()
    clearUsageCache()
  }
})

test("trae: usage 接口挂了 → error + 空窗口（卡片保留旧值）", async () => {
  clearUsageCache()
  const fake = installFetch(() => new Response("boom", { status: 500 }))
  try {
    const hooks = await traePlugin()({})
    const got = await hooks.auth.usage(async () => CN_AUTH)
    assert.deepEqual(got.windows, [])
    assert.match(got.error, /Trae 额度/)
  } finally {
    fake.restore()
    clearUsageCache()
  }
})

test("trae: 目录过滤——内部配置 / 下线开关 / 无显示名 / solo_agent 死键都不进列表", () => {
  const json = {
    data: {
      config_info_list: [
        { config_name: "glm-5.2", display_config: { display_name: "GLM-5.2" }, context_window_tokens: { dev: 200000 } },
        { config_name: "invisible", is_invisible_to_user: true, display_config: { display_name: "X" } },
        { config_name: "off", config_switch: false, display_config: { display_name: "X" } },
        { config_name: "template", display_config: { display_name: "" } },
        { config_name: "deepseek-v4-pro", display_config: { display_name: "旧死键" } },
        { config_name: "deepseek-v4-pro-official", display_config: { display_name: "正式版" } },
      ],
    },
  }
  const out = parseCnModels(json)
  assert.deepEqual(out.map((m) => m.id), ["glm-5.2", "deepseek-v4-pro-official"])
  assert.equal(out[0].context, 200_000)
  assert.equal(out[0].name, "GLM-5.2")
})

test("trae: summary 的可见性与限额口径", () => {
  const s = summarize({
    user_entitlement_pack_list: [
      { entitlement_base_info: { product_type: 1, quota: { credits_limit: 100 } }, usage: { credits_amount: 150 } },
    ],
  })
  assert.equal(s.limit, 100)
  assert.equal(s.used, 100, "used 不能超过 limit（上游可能报超）")
})

test("trae: summary 计算 free / 到期时间 / 到期会损失的积分（社区口径）", () => {
  const nowSec = Math.floor(Date.now() / 1000)
  const endSec = nowSec + 3600
  const s = summarize({
    is_credits_billing: true,
    user_entitlement_pack_list: [
      {
        entitlement_base_info: { product_type: 2, charge_amount: 0, end_time: endSec, quota: { credits_limit: 500 } },
        usage: { credits_amount: 50 },
      },
      {
        entitlement_base_info: { product_type: 1, charge_amount: 50, end_time: endSec + 3600, quota: { credits_limit: 100 } },
        usage: { credits_amount: 0 },
      },
    ],
  })
  assert.equal(s.limit, 600)
  assert.equal(s.free, true, "有免费包剩余 → free")
  assert.equal(s.until, endSec * 1000)
  assert.equal(s.lapsing, 450, "最早到期包未用的 450 积分")
})

test("trae: 4011 限流统一映射为 429 rate_limit_error（不再伪装成 400/登录失败）", async () => {
  const msg = "We're sorry, your requests have exceeded the rate limit. Please wait and try again later."
  const fromFrame = frameResponse({ code: 4011, message: msg })
  assert.equal(fromFrame.status, 429)
  const fBody = await fromFrame.json()
  assert.equal(fBody.error.type, "rate_limit_error")
  assert.equal(fBody.error.code, "rate_limited")
  assert.match(fBody.error.message, /4011/)

  const fromHttp = responseForUpstream(400, JSON.stringify({ code: 4011, message: msg }))
  assert.equal(fromHttp.status, 429)
  const hBody = await fromHttp.json()
  assert.equal(hBody.error.type, "rate_limit_error")
})