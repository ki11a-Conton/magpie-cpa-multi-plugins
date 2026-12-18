// workbuddy：装配形状 + 登录流程（全部走假 fetch，不出网）。
//
// 覆盖三件事：
//   ① 未登录时 config 声明了 provider，且 models 非空（否则宿主显示 "0 models"）
//   ② authorize() 不等用户 —— 只做一次 auth/state，真正的等待在 callback()
//   ③ callback() 拿 state → token → account，产出 accountId/uid/metadata

// 测试不许污染用户机器：模型快照等落盘数据全部进临时目录（并发跑多个测试文件时
// 也不会互相踩同一个 ~/.cache/magpie 文件）。
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-test-"))
import test from "node:test"
import assert from "node:assert/strict"

import { workbuddyPlugin } from "../src/providers/workbuddy/index.mjs"
import { PROVIDER, PROVIDER_NAME } from "../src/providers/workbuddy/context.mjs"

/** 装一个假 fetch，返回路由表里的响应并记录调用。 */
function fakeFetch(routes) {
  const calls = []
  const original = globalThis.fetch
  // 127.0.0.1 走真 fetch：那是插件自己的登录落地页
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    if (/^http:\/\/127\.0\.0\.1:/.test(url)) return original(input, init)
    calls.push({ url, init: init ?? {} })
    const key = Object.keys(routes).find((k) => url.includes(k))
    if (!key) throw new Error(`unexpected fetch: ${url}`)
    const value = routes[key]
    return typeof value === "function" ? value(url, init) : value
  }
  return { calls, restore: () => (globalThis.fetch = original) }
}

/** 跟着落地页 302 拿到真正的厂商登录页地址。 */
async function followStart(localUrl) {
  const res = await fetch(localUrl, { redirect: "manual" })
  assert.equal(res.status, 302, "落地页应当 302 到厂商登录页")
  return res.headers.get("location")
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

test("workbuddy: config 声明 cpa-workbuddy，未登录也有模型（对象形状 + tool_call）", async () => {
  const hooks = await workbuddyPlugin()({})
  const cfg = {}
  await hooks.config(cfg)

  const ids = Object.keys(cfg.provider)
  assert.deepEqual(ids, [PROVIDER])
  const prov = cfg.provider[PROVIDER]
  assert.equal(prov.name, PROVIDER_NAME)
  assert.equal(prov.npm, "@ai-sdk/openai-compatible")
  assert.ok(prov.api.startsWith("https://"), "api 必须是真实上游基址")

  const models = prov.models
  assert.ok(!Array.isArray(models), "模型表必须是对象（数组会被存成下标）")
  assert.ok(Object.keys(models).length > 0, "未登录时模型表不能为空")
  for (const [slot, m] of Object.entries(models)) {
    assert.equal(m.id, slot, `模型 ${slot} 的 id 必须是槽位名`)
    assert.ok(Array.isArray(m.modalities.input), "config 形状用 modalities.input 数组")
    assert.equal(typeof m.tool_call, "boolean", "config 形状用 tool_call（下划线）")
    assert.equal(m.toolcall, undefined, "config 形状不能出现 toolcall")
  }
})

test("workbuddy: auth 形状正确，method 是 oauth 且带 callback", async () => {
  const hooks = await workbuddyPlugin()({})
  assert.equal(hooks.auth.provider, PROVIDER)
  assert.ok(Array.isArray(hooks.auth.methods) && hooks.auth.methods.length >= 1)
  for (const m of hooks.auth.methods) {
    assert.equal(m.type, "oauth")
    assert.ok(m.label)
    assert.equal(typeof m.authorize, "function")
  }
  assert.equal(typeof hooks.auth.loader, "function")
  assert.equal(typeof hooks.auth.refresh, "function")
  assert.equal(typeof hooks.auth.usage, "function")
  assert.equal(hooks.provider.id, PROVIDER)
})

test("workbuddy: 未登录时 loader 返回 {}（宿主据此判断没有可用凭证）", async () => {
  const hooks = await workbuddyPlugin()({})
  assert.deepEqual(await hooks.auth.loader(async () => ({})), {})
  assert.deepEqual(await hooks.auth.loader(async () => undefined), {})
})

test("workbuddy: 未登录时 provider.models 退回静态表（仍能给模型能力）", async () => {
  const hooks = await workbuddyPlugin()({})
  const table = await hooks.provider.models(null, {})
  const first = Object.values(table)[0]
  assert.ok(first, "至少要有一个模型")
  assert.ok(first.capabilities.input && typeof first.capabilities.input.image === "boolean", "image 必须是布尔")
  assert.equal(typeof first.capabilities.toolcall, "boolean", "provider 形状用 toolcall")
})

test("workbuddy: authorize() 立刻返回；登录真正发生在 callback()", async () => {
  const fake = fakeFetch({
    "/v2/plugin/auth/state": json({ code: 0, data: { state: "state-abc123", authUrl: "https://www.codebuddy.cn/login?state=state-abc123" } }),
    "/v2/plugin/auth/token": json({
      code: 0,
      data: { accessToken: "AT1", refreshToken: "RT1", expiresIn: 3600, domain: "" },
    }),
    "/v2/plugin/login/account": json({ code: 0, data: { uid: 100001, nickname: "wei-a" } }),
  })
  try {
    const hooks = await workbuddyPlugin()({})
    const method = hooks.auth.methods[0]

    const started = Date.now()
    const flow = await method.authorize()
    const elapsed = Date.now() - started

    assert.ok(elapsed < 300, `authorize 不该等网络（用了 ${elapsed}ms）`)
    assert.match(flow.url, /^http:\/\/127\.0\.0\.1:\d+\/start$/, "先给本机落地页")
    assert.equal(flow.method, "auto")
    assert.equal(typeof flow.callback, "function")

    // 跟着落地页 302 才拿到服务端发的 authUrl
    const target = await followStart(flow.url)
    assert.match(target, /state-abc123/, "落地页 302 到服务端发的 authUrl")

    const auth = await flow.callback()
    assert.equal(auth.type, "success")
    assert.equal(auth.access, "AT1")
    assert.equal(auth.refresh, "RT1")
    assert.equal(auth.accountId, "wei-a", "accountId 是给人看的名字")
    assert.equal(auth.uid, "100001", "uid 是身份（数字也要转成串）")
    assert.equal(auth.metadata.uid, "100001")
    assert.equal(auth.metadata.region, "cn")
    assert.ok(auth.expires > Date.now(), "expires 由 expiresIn 推出")

    // 只有 auth/state（一次）被请求过；轮询/账号请求在 callback 里
    assert.ok(fake.calls.some((c) => /platform=CLI$/.test(c.url)), "CLI 平台登录")
  } finally {
    fake.restore()
  }
})

test("workbuddy: Intl 方法用 IDE 平台，且登录头不带 X-Requested-With", async () => {
  const fake = fakeFetch({
    "/v2/plugin/auth/state": json({ code: 0, data: { state: "intlstate99", authUrl: "https://www.codebuddy.ai/login?state=intlstate99" } }),
  })
  try {
    const hooks = await workbuddyPlugin()({})
    const method = hooks.auth.methods.find((m) => /Intl/.test(m.label))
    assert.ok(method, "必须有 Intl 登录按钮")
    const flow = await method.authorize()
    const target = await followStart(flow.url)
    assert.match(target, /^https:\/\/www\.codebuddy\.ai/, "Intl 登录页在 codebuddy.ai")
    const call = fake.calls.find((c) => c.url.includes("/v2/plugin/auth/state"))
    assert.match(call.url, /^https:\/\/www\.codebuddy\.ai\/v2\/plugin\/auth\/state\?platform=ide$/)
    const headers = call.init.headers
    assert.equal(headers["x-requested-with"], undefined, "Intl 登录头不能带 X-Requested-With")
    assert.equal(headers["x-ide-type"], "IDE")
  } finally {
    fake.restore()
  }
})

test("workbuddy: 登录接口挂了也不会卡住 authorize（落地页给出可读报错）", async () => {
  const original = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    if (/^http:\/\/127\.0\.0\.1:/.test(url)) return original(input)
    throw new Error("network down")
  }
  try {
    const hooks = await workbuddyPlugin()({})
    const flow = await hooks.auth.methods[0].authorize()
    assert.match(flow.url, /^http:\/\/127\.0\.0\.1:\d+\/start$/)
    const res = await fetch(flow.url, { redirect: "manual" })
    assert.equal(res.status, 500, "上游全挂时落地页报错而不是白等")
    await assert.rejects(() => flow.callback())
  } finally {
    globalThis.fetch = original
  }
})