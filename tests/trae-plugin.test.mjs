// 测试不许污染用户机器：模型快照等落盘数据全部进临时目录（并发跑多个测试文件时
// 也不会互相踩同一个 ~/.cache/magpie 文件）。
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-test-"))

// trae：装配形状 + 登录（本地回环 + PKCE + ExchangeToken，全程假 fetch）。
//
// 登录这一段是 trae 最脆弱的地方（厂商页面硬校验回调形状），所以这里做一次
// **真正的闭环**：authorize 起监听 → 跟着本地落地页 302 到登录页 → 我们自己去敲
// http://127.0.0.1:<port>/authorize → callback 换 token → 校验账号对象。
// 除了上游 HTTP，全是真的。

import test from "node:test"
import assert from "node:assert/strict"

import { traePlugin } from "../src/providers/trae/index.mjs"
import { PROVIDER, PROVIDER_NAME, staticModels } from "../src/providers/trae/context.mjs"

function installFetch(handler) {
  const calls = []
  // 127.0.0.1 的请求必须走**真** fetch：那是本插件自己的登录回环监听。
  const real = globalThis.fetch.bind(globalThis)
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    if (/^http:\/\/127\.0\.0\.1:/.test(url)) return real(input, init)
    const call = { url, init: init ?? {} }
    calls.push(call)
    return handler(call)
  }
  return { calls, restore: () => (globalThis.fetch = real) }
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

const EXCHANGE = { Result: { Token: "AT1", RefreshToken: "RT1", TokenExpireDuration: 3600, UserID: "u-1" } }
const USERINFO = { Result: { UID: "u-1", Nickname: "wei-a", EnterpriseID: "ent-1" } }

function upstreamRoutes(host = "https://api.trae.cn") {
  return (call) => {
    if (call.url.includes("GetLoginGuidance")) return json({ code: 0, data: { LoginHost: host } })
    if (call.url.includes("ExchangeToken")) return json(EXCHANGE)
    if (call.url.includes("GetUserInfo")) return json(USERINFO)
    throw new Error(`unexpected upstream: ${call.url}`)
  }
}

/** authorize() 返回的是本机落地页（/start），真正的登录页要跟着它的 302 走。 */
async function followStart(localUrl) {
  const res = await fetch(localUrl, { redirect: "manual" })
  assert.equal(res.status, 302, "落地页应当 302 到厂商登录页")
  return new URL(res.headers.get("location"))
}

test("trae: config 声明 cpa-trae，未登录也有模型（对象 + tool_call）", async () => {
  const hooks = await traePlugin()({})
  const cfg = {}
  await hooks.config(cfg)
  assert.deepEqual(Object.keys(cfg.provider), [PROVIDER])
  const prov = cfg.provider[PROVIDER]
  assert.equal(prov.name, PROVIDER_NAME)
  assert.equal(prov.npm, "@ai-sdk/openai-compatible")
  assert.ok(!Array.isArray(prov.models))
  assert.equal(Object.keys(prov.models).length, Object.keys(staticModels()).length)
  for (const [slot, m] of Object.entries(prov.models)) {
    assert.equal(m.id, slot)
    assert.ok(Array.isArray(m.modalities.input))
    assert.equal(typeof m.tool_call, "boolean")
    assert.equal(m.toolcall, undefined)
  }
  assert.ok(prov.models["glm-5.2"], "CN model")
  assert.ok(prov.models["claude-sonnet-4-5-intl"], "Intl model (suffixed)")
})

test("trae: auth 形状 + 三条登录方式", async () => {
  const hooks = await traePlugin()({})
  assert.equal(hooks.auth.provider, PROVIDER)
  assert.equal(hooks.auth.methods.length, 3)
  for (const m of hooks.auth.methods) {
    assert.equal(m.type, "oauth")
    assert.ok(m.label)
    assert.equal(typeof m.authorize, "function")
  }
  assert.equal(typeof hooks.auth.refresh, "function")
  assert.equal(typeof hooks.auth.usage, "function")
  assert.equal(hooks.provider.id, PROVIDER)
})

test("trae: auth.options 声明 agent_v5 开关（默认开，中英文案齐全）", async () => {
  const hooks = await traePlugin()({})
  assert.ok(Array.isArray(hooks.auth.options), "必须声明 auth.options 开关")
  const opt = hooks.auth.options.find((o) => o.key === "agent_v5")
  assert.ok(opt, "有 agent_v5 开关")
  assert.equal(opt.default, true)
  assert.ok(opt.label && opt.description)
  assert.ok(opt.labels?.zh && opt.descriptions?.zh)
  for (const o of hooks.auth.options) {
    assert.equal(typeof o.key, "string")
    assert.equal(typeof o.default, "boolean")
  }
})

test("trae: 未登录 loader 返回 {}，models 退回该谱系静态子集", async () => {
  const hooks = await traePlugin()({})
  assert.deepEqual(await hooks.auth.loader(async () => ({})), {})

  const cn = await hooks.provider.models(null, {})
  assert.ok(Object.keys(cn).length > 0)
  assert.ok(!Object.keys(cn).some((id) => id.endsWith("-intl")), "未登录默认按 CN 展示")

  const intl = await hooks.provider.models(null, { auth: { access: "", metadata: { variant: "intl" } } })
  assert.ok(Object.keys(intl).every((id) => id.endsWith("-intl") || id === "auto" || id === "work"))
})

test("trae: authorize() 不等网络（只起本地监听），登录页由落地页 302 出去", async () => {
  const fake = installFetch(upstreamRoutes())
  try {
    const hooks = await traePlugin()({})
    const method = hooks.auth.methods.find((m) => /Trae CN/.test(m.label))

    const started = Date.now()
    const flow = await method.authorize()
    const elapsed = Date.now() - started

    assert.ok(elapsed < 300, `authorize 不该等网络（用了 ${elapsed}ms）`)
    assert.equal(flow.method, "auto")
    assert.equal(typeof flow.callback, "function")
    assert.match(flow.url, /^http:\/\/127\.0\.0\.1:\d+\/start$/, "先给本机落地页")

    // 收掉监听（这个用例只验证 authorize 的时序）
    const cb = new URL(flow.url.replace("/start", "/authorize"))
    cb.searchParams.set("authCode", "ACTIME")
    await fetch(cb.toString(), { method: "GET" })
    await flow.callback().catch(() => {})
  } finally {
    fake.restore()
  }
})

test("trae: 登录闭环 —— 落地页 302 到厂商页，回环收到 authCode，callback 换到凭证", async () => {
  const fake = installFetch(upstreamRoutes())
  try {
    const hooks = await traePlugin()({})
    const method = hooks.auth.methods.find((m) => /Trae CN/.test(m.label))
    const flow = await method.authorize()

    const url = await followStart(flow.url)
    assert.equal(url.host, "api.trae.cn", "登录页 host 来自 GetLoginGuidance")
    assert.equal(url.pathname, "/authorization")
    const q = url.searchParams
    assert.equal(q.get("auth_from"), "trae")
    assert.equal(q.get("client_id"), "ono9krqynydwx5")
    assert.equal(q.get("auth_type"), "local")
    assert.equal(q.get("code_challenge_method"), "S256")
    assert.ok(q.get("code_challenge"), "必须有 PKCE challenge")
    assert.ok(q.get("login_trace_id"))
    const callbackUrl = q.get("auth_callback_url")
    assert.match(callbackUrl, /^http:\/\/127\.0\.0\.1:\d+\/authorize$/, "厂商页面只认这个形状")
    assert.ok(q.get("device_id") && q.get("machine_id"))

    // 扮演厂商页面：把回调打到回环监听上
    const cb = new URL(callbackUrl)
    cb.searchParams.set("authCode", "AC1")
    cb.searchParams.set("codeVerifier", q.get("code_challenge"))
    const ping = await fetch(cb.toString(), { method: "GET" })
    assert.equal(ping.status, 200)

    const auth = await flow.callback()
    assert.equal(auth.type, "success")
    assert.equal(auth.access, "AT1")
    assert.equal(auth.refresh, "RT1")
    assert.equal(auth.uid, "u-1")
    assert.equal(auth.accountId, "wei-a")
    assert.equal(auth.metadata.variant, "cn")
    assert.equal(auth.metadata.domain, "trae.cn")
    assert.ok(auth.metadata.devicePublicKey.includes("BEGIN PUBLIC KEY"), "设备公钥要随凭证落盘")
    assert.ok(auth.metadata.devicePrivateKey.includes("PRIVATE KEY"))
    // 2026-12-18：CN/SOLO 的设备形状改为 15 位数字 + 64 位 hex（客户端 device
    // service 的真实形状）。旧的 16 位数字 + UUID 会被模型服务答流内 4011。
    assert.match(auth.metadata.deviceId, /^\d{15}$/)
    assert.match(auth.metadata.machineId, /^[0-9a-f]{64}$/)
    assert.ok(auth.expires > Date.now())

    // 换 token 的 body 必须带 DeviceInfo（缺公钥上游会 401/20405）
    const exchange = fake.calls.find((c) => c.url.includes("ExchangeToken"))
    const sent = JSON.parse(exchange.init.body)
    assert.equal(sent.ClientID, "ono9krqynydwx5")
    assert.equal(sent.AuthCode, "AC1")
    assert.ok(sent.CodeVerifier)
    assert.equal(sent.DeviceInfo.PlatformCode, "IDE_PC")
    assert.equal(sent.DeviceInfo.DeviceType, "PC")
    assert.ok(sent.DeviceInfo.DevicePublicKey.includes("BEGIN PUBLIC KEY"))
    assert.ok(sent.IDEVersion)
  } finally {
    fake.restore()
  }
})

test("trae: SOLO 登录用另一个 client_id（谱系绑定）", async () => {
  const fake = installFetch(upstreamRoutes())
  try {
    const hooks = await traePlugin()({})
    const method = hooks.auth.methods.find((m) => /SOLO/.test(m.label))
    const flow = await method.authorize()
    const q = (await followStart(flow.url)).searchParams
    assert.equal(q.get("auth_from"), "solo")
    assert.equal(q.get("client_id"), "en1oxy7wnw8j9n")
    const cb = new URL(q.get("auth_callback_url"))
    cb.searchParams.set("authCode", "AC2")
    await fetch(cb.toString(), { method: "GET" })
    const auth = await flow.callback()
    assert.equal(auth.metadata.variant, "solo")
    const exchange = fake.calls.find((c) => c.url.includes("ExchangeToken"))
    assert.equal(JSON.parse(exchange.init.body).ClientID, "en1oxy7wnw8j9n")
    assert.equal(JSON.parse(exchange.init.body).DeviceInfo.PlatformCode, "SOLO_PC")
  } finally {
    fake.restore()
  }
})

test("trae: Intl 登录走 marscode 的 guidance，凭证标 trae.ai", async () => {
  const fake = installFetch(upstreamRoutes("https://www.trae.ai"))
  try {
    const hooks = await traePlugin()({})
    const method = hooks.auth.methods.find((m) => /Intl/.test(m.label))
    const flow = await method.authorize()
    const url = await followStart(flow.url)
    assert.equal(url.host, "www.trae.ai")
    const q = url.searchParams
    assert.equal(q.get("client_id"), "ono9krqynydwx5")
    assert.equal(q.get("x_app_version"), "3.5.66")
    const cb = new URL(q.get("auth_callback_url"))
    cb.searchParams.set("authCode", "AC3")
    await fetch(cb.toString(), { method: "GET" })
    const auth = await flow.callback()
    assert.equal(auth.metadata.variant, "intl")
    assert.equal(auth.metadata.domain, "trae.ai")
    assert.equal(auth.metadata.region, "US-East")
  } finally {
    fake.restore()
  }
})

test("trae: guidance 挂了也能出登录 URL（降级到默认 host，源里同样这么做）", async () => {
  // 上游全挂，但 127.0.0.1 仍要通
  const fake = installFetch(() => {
    throw new Error("network down")
  })
  try {
    const hooks = await traePlugin()({})
    const flow = await hooks.auth.methods[0].authorize()
    const url = await followStart(flow.url)
    assert.equal(url.host, "api.trae.cn", "降级到默认登录 host")
    assert.ok(url.searchParams.get("code_challenge"))
    // 收掉监听
    const cb = new URL(url.searchParams.get("auth_callback_url"))
    cb.searchParams.set("authCode", "ACX")
    await fetch(cb.toString(), { method: "GET" })
    await flow.callback().catch(() => {})
  } finally {
    fake.restore()
  }
})