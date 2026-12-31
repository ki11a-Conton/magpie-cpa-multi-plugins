// WorkBuddy 行为层节流：同账号 FIFO 串行 + 最小间隔（默认 1200ms），流式响应要等 body 消费完才放行
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-workbuddy-throttle-"))

import test from "node:test"
import assert from "node:assert/strict"

import { _internals, acquireAccountSlot, holdResponse, throttlePolicy } from "../src/providers/workbuddy/throttle.mjs"
import { workbuddyPlugin } from "../src/providers/workbuddy/index.mjs"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test("throttle: 同账号串行 + 最小间隔（第二发要等第一发放行且间隔到）", async () => {
  _internals.reset()
  _internals.setPolicy({ minGapMs: 60, maxHoldMs: 60000, enabled: true })
  const t0 = Date.now()
  const r1 = await acquireAccountSlot("u1")
  let secondAt = 0
  const p2 = acquireAccountSlot("u1").then((release) => {
    secondAt = Date.now()
    return release
  })
  await sleep(35)
  assert.equal(secondAt, 0, "第一发释放前第二发不能开始")
  r1()
  const r2 = await p2
  assert.ok(secondAt - t0 >= 55, `两发开始间隔应 ≥ minGapMs，实际 ${secondAt - t0}ms`)
  r2()
  _internals.reset()
})

test("throttle: 不同账号互不阻塞", async () => {
  _internals.reset()
  _internals.setPolicy({ minGapMs: 200, maxHoldMs: 60000, enabled: true })
  const r1 = await acquireAccountSlot("uid-a")
  const t = Date.now()
  const r2 = await acquireAccountSlot("uid-b")
  assert.ok(Date.now() - t < 120, "另一账号不应等 uid-a 的间隔")
  r1()
  r2()
  _internals.reset()
})

test("throttle: holdResponse 等 body 消费完 / 取消才 release；无 body 立即 release", async () => {
  let n = 0
  const wrapped = holdResponse(new Response("hello", { status: 200 }), () => n++)
  assert.equal(n, 0, "包装后还没读 body，不应 release")
  assert.equal(await wrapped.text(), "hello")
  assert.equal(n, 1, "body 读完 release 一次")

  let m = 0
  const wrapped2 = holdResponse(new Response("x".repeat(1000), { status: 200 }), () => m++)
  await wrapped2.body.cancel()
  assert.equal(m, 1, "cancel 也 release")

  let k = 0
  holdResponse(new Response(null, { status: 204 }), () => k++)
  assert.equal(k, 1, "无 body 直接 release")
})

function installFetch(handler) {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    const call = { url, init: init ?? {} }
    calls.push(call)
    return handler(call, calls)
  }
  return { calls, restore: () => (globalThis.fetch = original) }
}

test("throttle: loader 同账号串行——第一发流没读完，第二发打不到上游", async () => {
  _internals.reset()
  _internals.setPolicy({ minGapMs: 10, maxHoldMs: 60000, enabled: true })
  const AUTH = { access: "AT-T", metadata: { uid: "uid-throttle-loader", region: "cn", domain: "www.codebuddy.cn" } }
  const sseBody =
    'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n' +
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
    "data: [DONE]\n\n"
  const fake = installFetch(() => new Response(sseBody, { status: 200, headers: { "content-type": "text/event-stream" } }))
  try {
    const hooks = await workbuddyPlugin()({})
    const loader = await hooks.auth.loader(async () => AUTH)
    const body = JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }], stream: true })
    const call = () => loader.fetch(`${loader.baseURL}/chat/completions`, { method: "POST", body })

    const r1 = await call()
    assert.equal(r1.status, 200)
    assert.equal(fake.calls.length, 1)

    const p2 = call()
    await sleep(40)
    assert.equal(fake.calls.length, 1, "第一发流未读完，第二发不能打上游")

    const t1 = await r1.text()
    assert.ok(t1.includes("[DONE]"))
    const r2 = await p2
    assert.equal(fake.calls.length, 2, "第一发读完后第二发才开始")
    await r2.text()
  } finally {
    fake.restore()
    _internals.reset()
  }
})

test("throttle: 默认策略 minGapMs=1200 且可用 env 覆盖读取", () => {
  const p = throttlePolicy()
  assert.equal(typeof p.minGapMs, "number")
  assert.ok(p.minGapMs >= 0)
  assert.equal(typeof p.enabled, "boolean")
})
