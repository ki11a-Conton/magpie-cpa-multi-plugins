// 复审回归：登录形状、回调拒绝清理、SOLO 聚合与按账号快照。
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-trae-audit-"))

import test from "node:test"
import assert from "node:assert/strict"

import {
  authOf,
  buildDeviceInfo,
  exchangeUrlsFor,
  getUserInfo,
  newDeviceIdentity,
  openCallbackListener,
  verificationUrl,
} from "../src/providers/trae/login.mjs"
import { newLoginTraceId, newMachineId } from "../src/providers/trae/util.mjs"
import { soloOnce } from "../src/providers/trae/solosse.mjs"
import { _internal as refreshInternal } from "../src/providers/trae/refresh.mjs"
import { modelsHook } from "../src/providers/trae/models.mjs"
import { summarize } from "../src/providers/trae/usage.mjs"

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const DEVICE = {
  deviceId: "1234567890123456",
  machineId: "123e4567-e89b-42d3-a456-426614174000",
  devicePublicKey: "pub",
  devicePrivateKey: "priv",
}

function installFetch(handler, { loopback = false } = {}) {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    if (loopback && /^http:\/\/127\.0\.0\.1:/.test(url)) return original(input, init)
    const call = { url, init: init ?? {} }
    calls.push(call)
    return handler(call)
  }
  return { calls, restore: () => (globalThis.fetch = original) }
}

const sse = (text) => new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } })

test("trae audit: 登录回调 reject 后 finally 派生 promise 也有人接（无 unhandledRejection）", async () => {
  const listener = await openCallbackListener({})
  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on("unhandledRejection", onUnhandled)
  try {
    const response = await fetch(`${listener.callbackUrl}?error=access_denied`, { method: "GET" })
    assert.equal(response.status, 400)
    await assert.rejects(listener.done, /authCode/)
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(unhandled, [])
  } finally {
    process.off("unhandledRejection", onUnhandled)
    listener.close()
  }
})

test("trae audit: 设备形状按谱系走（CN 15 位 + 64 hex，Intl 19 位 + 32 hex）", () => {
  // 2026-12-18 实测：Trae CN 的模型服务要 15 位数字 device id + 64 位 hex machine id；
  // 旧的 16 位 + UUID 形状会被答流内 code 4011（见 src/providers/trae/device.mjs）。
  const cn = newDeviceIdentity("cn")
  assert.match(cn.deviceId, /^\d{15}$/)
  assert.match(cn.machineId, /^[0-9a-f]{64}$/)
  const solo = newDeviceIdentity("solo")
  assert.match(solo.deviceId, /^\d{15}$/)
  assert.match(solo.machineId, /^[0-9a-f]{64}$/)
  const intl = newDeviceIdentity("intl")
  assert.match(intl.deviceId, /^\d{19}$/)
  assert.match(intl.machineId, /^[0-9a-f]{32}$/)
  // login_trace_id 仍是 RFC4122 UUID v4（授权页要求）
  assert.match(newLoginTraceId(), UUID_V4)
})

test("trae audit: SOLO 登录 URL 带 hide_saas_login，CN/Intl 不带", () => {
  const base = { callbackUrl: "http://127.0.0.1:12345/authorize", device: DEVICE, traceId: DEVICE.machineId, challenge: "c", loginHost: "https://www.trae.cn" }
  const solo = new URL(verificationUrl({ ...base, variant: "solo" }))
  assert.equal(solo.searchParams.get("hide_saas_login"), "true")
  assert.equal(new URL(verificationUrl({ ...base, variant: "cn" })).searchParams.has("hide_saas_login"), false)
  assert.equal(new URL(verificationUrl({ ...base, variant: "intl", loginHost: "https://www.trae.ai" })).searchParams.has("hide_saas_login"), false)
})

test("trae audit: Intl DeviceInfo 用 CPAINTL + Microsoft，凭证 region/apiHost 与 Go 一致", () => {
  const identity = newDeviceIdentity("intl")
  const info = buildDeviceInfo(identity, "intl")
  assert.equal(info.DeviceName, "DESKTOP-CPAINTL")
  assert.equal(info.DeviceBrand, "Microsoft")
  assert.equal(info.DeviceModel, "83DG")
  assert.ok(info.DevicePublicKey.includes("BEGIN PUBLIC KEY"))

  const auth = authOf({ variant: "intl", access: "AT", refresh: "RT", expires: 1, uid: "u", device: identity, loginHost: "https://www.trae.ai" })
  assert.equal(auth.metadata.region, "US-East")
  assert.equal(auth.metadata.apiHost, "https://api.marscode.com")
})

test("trae audit: GetUserInfo 用 X-Cloudide-Token，并读取 ScreenName", async () => {
  const fake = installFetch(() => new Response(JSON.stringify({ Result: { UserID: "u-1", ScreenName: "真实昵称" } }), { status: 200 }))
  try {
    const got = await getUserInfo({ access: "AT1", metadata: { variant: "cn" } })
    assert.deepEqual(got, { uid: "u-1", nickname: "真实昵称", enterpriseId: "" })
    const headers = fake.calls[0].init.headers
    assert.equal(headers["x-cloudide-token"], "AT1")
    assert.equal(headers.authorization, undefined)
  } finally {
    fake.restore()
  }
})

test("trae audit: 回环回调接受 Go 支持的 authCodeInfo / authorization_code 形状", async () => {
  for (const query of [
    `authCodeInfo=${encodeURIComponent(JSON.stringify({ authCode: "AC-INFO" }))}`,
    "authorization_code=AC-DIRECT",
  ]) {
    const listener = await openCallbackListener({})
    try {
      const response = await fetch(`${listener.callbackUrl}?${query}`)
      assert.equal(response.status, 200)
      const cb = await listener.done
      assert.match(cb.authCode, /^AC-/)
    } finally {
      listener.close()
    }
  }
})

test("trae audit: auth-code ExchangeToken 保留 loginHost 派生的末位回退", () => {
  const cn = exchangeUrlsFor("cn", "https://api.trae.cn")
  assert.ok(cn.includes("https://www.trae.cn/trae/api/v3/oauth/ExchangeToken"))

  const intl = exchangeUrlsFor("intl", "https://www.trae.ai")
  assert.equal(intl[0], "https://growsg-normal.trae.ai/trae/api/v3/oauth/ExchangeToken")
  assert.ok(intl.includes("https://www.trae.ai/trae/api/v3/oauth/ExchangeToken"))
  assert.ok(intl.indexOf("https://www.trae.ai/trae/api/v3/oauth/ExchangeToken") > 0)
})

test("trae audit: 原始 userInfo JSON 可在 GetUserInfo 失败时兜底 uid/ScreenName", async () => {
  const { traePlugin } = await import("../src/providers/trae/index.mjs")
  const fake = installFetch((call) => {
    if (call.url.includes("GetLoginGuidance")) return new Response(JSON.stringify({ code: 0, data: { LoginHost: "https://api.trae.cn" } }), { status: 200 })
    if (call.url.includes("ExchangeToken")) {
      return new Response(JSON.stringify({ Result: { Token: "AT-CB", RefreshToken: "RT-CB", TokenExpireDuration: 3600 } }), { status: 200 })
    }
    if (call.url.includes("GetUserInfo")) return new Response("unavailable", { status: 401 })
    throw new Error(`unexpected ${call.url}`)
  }, { loopback: true })
  try {
    const hooks = await traePlugin()({})
    const flow = await hooks.auth.methods[0].authorize()
    const start = await fetch(flow.url, { redirect: "manual" })
    const target = new URL(start.headers.get("location"))
    const cb = new URL(target.searchParams.get("auth_callback_url"))
    cb.searchParams.set("authCode", "AC-CB")
    cb.searchParams.set("userInfo", JSON.stringify({ UserID: "uid-callback", ScreenName: "回调昵称" }))
    assert.equal((await fetch(cb.toString())).status, 200)
    const auth = await flow.callback()
    assert.equal(auth.uid, "uid-callback")
    assert.equal(auth.accountId, "回调昵称")
  } finally {
    fake.restore()
  }
})

test("trae audit: Intl refresh 全候选都用 Go 的 /cloudide ExchangeToken 路径", () => {
  const urls = refreshInternal.refreshUrls("intl", "https://api.marscode.com")
  assert.ok(urls.length > 1)
  assert.ok(urls.every((url) => url.includes("/cloudide/api/v3/trae/oauth/ExchangeToken")), urls.join("\n"))
  assert.equal(urls[0], "https://api.marscode.com/cloudide/api/v3/trae/oauth/ExchangeToken")
})

test("trae audit: 非流式 SOLO 按 index 合并分片工具名与参数", async () => {
  const body = [
    "event:output",
    'data:{"tool_calls":[{"index":0,"id":"c1","function_call":{"name":"read","arguments":"{\\"pa"}}]}',
    "",
    "event:output",
    'data:{"tool_calls":[{"index":0,"function_call":{"arguments":"th\\":\\"a.txt\\"}"}}]}',
    "",
    "event:done",
    'data:{"finish_reason":"stop"}',
    "",
  ].join("\n")
  const res = await soloOnce(sse(body), { model: "m" })
  assert.equal(res.status, 200)
  const json = await res.json()
  assert.equal(json.choices[0].message.tool_calls.length, 1)
  const call = json.choices[0].message.tool_calls[0]
  assert.equal(call.function.name, "read")
  assert.deepEqual(JSON.parse(call.function.arguments), { path: "a.txt" })
})

test("trae audit: 非流式 SOLO 也接受单个 object 形状的 tool_call", async () => {
  const body = 'event:output\ndata:{"tool_calls":{"index":0,"id":"c1","function_call":{"name":"read","arguments":"{}"}}}\n\nevent:done\ndata:{"finish_reason":"stop"}\n\n'
  const res = await soloOnce(sse(body), { model: "m" })
  assert.equal(res.status, 200)
  const json = await res.json()
  assert.equal(json.choices[0].message.tool_calls.length, 1)
  assert.equal(json.choices[0].message.tool_calls[0].function.name, "read")
})

test("trae audit: quota 分层按 EffectiveQuota 整层选择，不跨层拼字段", () => {
  const s = summarize({
    user_entitlement_pack_list: [
      {
        entitlement_base_info: {
          product_type: 1,
          quota: { basic_usage_limit: 10 },
          product_extra: { subscription_extra: { quota: { credits_limit: 100 } } },
        },
        usage: { credits_amount: 20 },
      },
    ],
  })
  assert.equal(s.limit, 0)
  assert.equal(s.used, 0)
  assert.equal(s.unknownLimit, true)
})

test("trae audit: 一个账号的实时目录快照不会泄给同谱系另一个账号", async () => {
  const a = { access: "AT-A", metadata: { uid: "uid-a", variant: "cn" } }
  const b = { access: "AT-B", metadata: { uid: "uid-b", variant: "cn" } }
  const live = {
    data: {
      config_info_list: [{ config_name: "account-a-only", display_config: { display_name: "A only" }, context_window_tokens: { dev: 123 } }],
    },
  }
  const fake = installFetch((call) => {
    if (call.init.headers.authorization === "Cloud-IDE-JWT AT-A") return new Response(JSON.stringify(live), { status: 200 })
    throw new Error("discovery unavailable")
  })
  try {
    const hook = modelsHook()
    const tableA = await hook(null, { auth: a })
    assert.ok(tableA["account-a-only"])
    const tableB = await hook(null, { auth: b })
    assert.equal(tableB["account-a-only"], undefined)
  } finally {
    fake.restore()
  }
})

test("trae audit: Uint8Array 请求仍参与模型谱系判定", async () => {
  const { traePlugin } = await import("../src/providers/trae/index.mjs")
  const hooks = await traePlugin()({})
  const loader = await hooks.auth.loader(async () => ({ access: "AT", metadata: { uid: "u", variant: "cn" } }))
  const fake = installFetch(() => { throw new Error("不应出网") })
  try {
    const body = new TextEncoder().encode(JSON.stringify({ model: "gpt-5.2-intl", stream: true, messages: [] }))
    const res = await loader.fetch(`${loader.baseURL}/chat/completions`, { method: "POST", body })
    assert.equal(res.status, 403)
    assert.equal((await res.json()).error.code, "variant_mismatch")
    assert.equal(fake.calls.length, 0)
  } finally {
    fake.restore()
  }
})
