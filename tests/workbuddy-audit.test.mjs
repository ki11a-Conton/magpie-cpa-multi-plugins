// 复审回归：SSE 工具形状、错误封窗、双 UA 目录与按账号缓存。
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-workbuddy-audit-"))

import test from "node:test"
import assert from "node:assert/strict"

import { chatOnce, chatStream } from "../src/providers/workbuddy/stream.mjs"
import { responseForUpstream, resetRateLimits } from "../src/providers/workbuddy/errors.mjs"
import { discoverModels, modelsHook } from "../src/providers/workbuddy/models.mjs"
import { clearUsageCache, usageHook } from "../src/providers/workbuddy/usage.mjs"
import { workbuddyPlugin } from "../src/providers/workbuddy/index.mjs"

const AUTH = {
  access: "AT1",
  refresh: "RT1",
  metadata: { uid: "shared-uid", region: "cn", domain: "", loginPlatform: "CLI" },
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

async function readError(res) {
  return { status: res.status, body: await res.json() }
}

test("workbuddy audit: 非流式合并分片工具名，并把 stop 修正为 tool_calls", async () => {
  const body = [
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"re","arguments":"{\\"pa"}}]}}]}',
    "",
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"name":"ad","arguments":"th\\":\\"a.txt\\"}"}}]}}]}',
    "",
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
    "",
    "data: [DONE]",
    "",
  ].join("\n")
  const res = await chatOnce(sse(body), { model: "m" })
  assert.equal(res.status, 200)
  const json = await res.json()
  assert.equal(json.choices[0].finish_reason, "tool_calls")
  assert.equal(json.choices[0].message.tool_calls.length, 1)
  assert.equal(json.choices[0].message.tool_calls[0].function.name, "read")
  assert.deepEqual(JSON.parse(json.choices[0].message.tool_calls[0].function.arguments), { path: "a.txt" })
})

test("workbuddy audit: 流式终端 stop 在见过 tool_calls 后也改成 tool_calls", async () => {
  const body = [
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"read","arguments":"{}"}}]}}]}',
    "",
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
    "",
    "data: [DONE]",
    "",
  ].join("\n")
  const res = await chatStream(sse(body), { model: "m" })
  assert.equal(res.status, 200)
  const text = await res.text()
  assert.match(text, /"finish_reason":"tool_calls"/)
  assert.doesNotMatch(text, /"finish_reason":"stop"/)
})

test("workbuddy audit: 只有空 tool_calls 壳时仍按 empty_stream 失败", async () => {
  const body = 'data: {"choices":[{"index":0,"delta":{"tool_calls":[]},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
  const res = await chatOnce(sse(body), { model: "m" })
  const got = await readError(res)
  assert.equal(got.status, 400)
  assert.equal(got.body.error.code, "empty_stream")
})

test("workbuddy audit: event:error 即使没有 data 也走 onError，而不是 empty_stream", async () => {
  let seen
  const res = await chatStream(sse("event:error\n\n"), {
    model: "m",
    onError: (err) => {
      seen = err
      return new Response(JSON.stringify({ error: { code: "upstream_event", message: err.message } }), { status: 400, headers: { "content-type": "application/json" } })
    },
  })
  assert.ok(seen)
  assert.equal(res.status, 400)
  assert.equal((await res.json()).error.code, "upstream_event")
})

test("workbuddy audit: 402 积分耗尽映射成 401 sign-in 语义", async () => {
  const res = responseForUpstream(402, JSON.stringify({ code: 11140, msg: "no credits" }), { auth: AUTH, model: "m" })
  const got = await readError(res)
  assert.equal(got.status, 401)
  assert.equal(got.body.error.code, "sign_in_expired")
})

test("workbuddy audit: 6004 没有可解析重置时刻也默认快速失败 60 秒", async () => {
  resetRateLimits()
  const fake = installFetch(() => new Response(JSON.stringify({ code: 6004, msg: "model frequency limited" }), { status: 429 }))
  try {
    const hooks = await workbuddyPlugin()({})
    const loader = await hooks.auth.loader(async () => AUTH)
    const call = () => loader.fetch(`${loader.baseURL}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal((await call()).status, 403)
    assert.equal((await call()).status, 403)
    assert.equal(fake.calls.length, 1, "第二次应由 (uid,model) 注册表本地拦截")
  } finally {
    fake.restore()
    resetRateLimits()
  }
})

test("workbuddy audit: 双 UA 目录取并集，CLI 探测同时带 CLI X-IDE 头", async () => {
  const auth = { ...AUTH, metadata: { ...AUTH.metadata, region: "global", domain: "workbuddy.ai" } }
  const fake = installFetch((call) => {
    const ua = call.init.headers["user-agent"]
    const id = ua.startsWith("CodeBuddyIDE/") ? "ide-only" : "cli-only"
    return new Response(JSON.stringify({ code: 0, data: { models: [{ id, name: id, maxOutputTokens: 1024 }] } }), { status: 200 })
  })
  try {
    const list = await discoverModels(auth)
    assert.deepEqual(new Set(list.map((m) => m.id)), new Set(["ide-only", "cli-only"]))
    const cli = fake.calls.find((call) => call.init.headers["user-agent"].startsWith("CLI/"))
    assert.ok(cli)
    assert.equal(cli.init.headers["x-ide-type"], "CLI")
    assert.equal(cli.init.headers["x-ide-name"], "CLI")
    assert.equal(cli.init.headers["x-ide-version"], "2.63.2")
  } finally {
    fake.restore()
  }
})

test("workbuddy audit: CN 目录探测优先用官方 WorkBuddy UA，带 X-Client-*/X-IDE-Version/X-Product-Version 且无 X-Codebuddy-Request", async () => {
  const fake = installFetch(() => new Response(JSON.stringify({ code: 0, data: { models: [{ id: "official-ua-model", name: "m", maxOutputTokens: 1024 }] } }), { status: 200 }))
  try {
    const list = await discoverModels(AUTH)
    assert.ok(list.find((m) => m.id === "official-ua-model"))
    const official = fake.calls.find((c) => String(c.init.headers["user-agent"]).startsWith("WorkBuddy/"))
    assert.ok(official, "应发出官方 WorkBuddy UA 的 /v3/config 请求")
    const h = official.init.headers
    assert.equal(h["user-agent"], "WorkBuddy/5.14.2 WorkBuddy/5.14.2 CLI/2.191.1")
    assert.equal(h["x-client-version"], "5.14.2")
    assert.equal(h["x-client-platform"], process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux")
    assert.equal(h["x-client-product"], "WorkBuddy")
    assert.equal(h["x-ide-version"], "5.14.2")
    assert.equal(h["x-product-version"], "5.14.2")
    assert.match(String(h["x-request-id"]), /^[0-9a-f]{32}$/)
    assert.equal(h["x-user-id"], "shared-uid")
    assert.equal(h["x-codebuddy-request"], undefined, "官方 5.14.2 /v3/config 不带 X-Codebuddy-Request")
    assert.equal(h["x-ide-type"], undefined, "官方 /v3/config 不带 X-IDE-Type")
  } finally {
    fake.restore()
  }
})

test("workbuddy audit: 一个账号的目录快照不会泄给同 realm 另一个账号", async () => {
  const a = { access: "AT-A", metadata: { uid: "uid-a", region: "cn", domain: "" } }
  const b = { access: "AT-B", metadata: { uid: "uid-b", region: "cn", domain: "" } }
  const fake = installFetch((call) => {
    if (call.init.headers.authorization === "Bearer AT-A") {
      return new Response(JSON.stringify({ code: 0, data: { models: [{ id: "account-a-only", name: "A only", maxOutputTokens: 1024 }] } }), { status: 200 })
    }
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

test("workbuddy audit: 相同 uid 的不同 realm 不共享额度缓存", async () => {
  clearUsageCache()
  const fake = installFetch((call) => {
    const size = call.url.startsWith("https://www.codebuddy.cn/") ? 100 : 200
    return new Response(
      JSON.stringify({
        code: 0,
        data: {
          Packages: [
            {
              PackageCode: "TCACA_code_007_nzdH5h4Nl0",
              CycleTotalCapacity: String(size),
              CycleRemainCapacity: String(size),
              CycleUsedCapacity: "0",
            },
          ],
          CreditGroups: [],
          SubscriptionPackageName: "测试版",
          IsPaidUser: false,
        },
      }),
      { status: 200 },
    )
  })
  try {
    const hook = usageHook()
    const cn = await hook(async () => AUTH)
    const intl = await hook(async () => ({ ...AUTH, metadata: { ...AUTH.metadata, region: "intl", domain: "codebuddy.ai" } }))
    const cnCredits = cn.windows.find((w) => w.name === "Credits")
    const intlCredits = intl.windows.find((w) => w.name === "Credits")
    assert.equal(cnCredits.limit, 100)
    assert.equal(intlCredits.limit, 200)
    assert.equal(fake.calls.length, 2)
    assert.ok(fake.calls.every((c) => c.url.endsWith("/billing/meter/get-user-resource-summary")))
  } finally {
    fake.restore()
    clearUsageCache()
  }
})

test("workbuddy audit: Uint8Array stream=true 请求仍返回 SSE", async () => {
  const chunks = 'data: {"choices":[{"index":0,"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n'
  const fake = installFetch(() => sse(chunks))
  try {
    const hooks = await workbuddyPlugin()({})
    const loader = await hooks.auth.loader(async () => AUTH)
    const body = new TextEncoder().encode(JSON.stringify({ model: "m", stream: true, messages: [{ role: "user", content: "hi" }] }))
    const res = await loader.fetch(`${loader.baseURL}/chat/completions`, { method: "POST", body })
    assert.equal(res.status, 200)
    assert.match(res.headers.get("content-type"), /event-stream/)
    assert.match(await res.text(), /"content":"ok"/)
  } finally {
    fake.restore()
  }
})

test("workbuddy audit: auth/state reject 被落地页与 callback 接住，无 unhandledRejection", async () => {
  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on("unhandledRejection", onUnhandled)
  const fake = installFetch(() => { throw new Error("network down") }, { loopback: true })
  try {
    const hooks = await workbuddyPlugin()({})
    const flow = await hooks.auth.methods[0].authorize()
    const res = await fetch(flow.url, { redirect: "manual" })
    assert.equal(res.status, 500)
    await assert.rejects(flow.callback())
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(unhandled, [])
  } finally {
    fake.restore()
    process.off("unhandledRejection", onUnhandled)
  }
})
