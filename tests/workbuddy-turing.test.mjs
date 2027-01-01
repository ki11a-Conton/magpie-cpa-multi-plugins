// WorkBuddy 5.14.2 的 Turing 设备风控头（X-Device-Token / X-Device-Token-Error）
//   对齐官方 CLI 2.191.1 的 turing-device-token-service：
//   · 有 token 时注入 x-device-token，同进程缓存，不重复向 SDK 取
//   · 采到空结果 → x-device-token-error: -100004；客户端失败 → -100005；可信域数字码原样
//   · token 优先于 error：有旧 token 时刷新失败仍用旧 token
//   · 有界等待只给第一次请求（FIRST_WAIT_MS=5000），之后不再等
//   · 测试环境默认禁用真实 SDK/网络

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-wb-turing-"))

import test from "node:test"
import assert from "node:assert/strict"

import { _internals, turingDeviceToken, withTuringDeviceToken } from "../src/providers/workbuddy/turing.mjs"

const AUTH = { access: "AT", metadata: { region: "cn", uid: "u1" } }

test("workbuddy turing: 有 token 时写入 x-device-token 并缓存", async () => {
  _internals.reset()
  let calls = 0
  _internals.setTestTokenSource(async () => {
    calls += 1
    return "v3:test-device-token"
  })
  const a = await withTuringDeviceToken({ "x-user-id": "u1" }, AUTH)
  assert.equal(a["x-device-token"], "v3:test-device-token")
  assert.equal(a["x-user-id"], "u1", "不覆盖已有头")
  assert.equal(a["x-device-token-error"], undefined)
  const b = await withTuringDeviceToken({}, AUTH)
  assert.equal(b["x-device-token"], "v3:test-device-token")
  assert.equal(calls, 1, "同进程应复用缓存 token")
  assert.equal(_internals.snapshot().firstWaitApplied, true, "第一次请求用掉唯一一次有界等待")
  _internals.reset()
})

test("workbuddy turing: SDK 抛错 → x-device-token-error: -100005（客户端失败）", async () => {
  _internals.reset()
  _internals.setTestTokenSource(async () => {
    throw new Error("TURING_UNAVAILABLE")
  })
  const h = await withTuringDeviceToken({}, AUTH)
  assert.equal(h["x-device-token"], undefined)
  assert.equal(h["x-device-token-error"], "-100005")
  assert.equal(await turingDeviceToken(), "")
  _internals.reset()
})

test("workbuddy turing: SDK 返回空 → x-device-token-error: -100004（空结果）", async () => {
  _internals.reset()
  _internals.setTestTokenSource(async () => "")
  const h = await withTuringDeviceToken({}, AUTH)
  assert.equal(h["x-device-token"], undefined)
  assert.equal(h["x-device-token-error"], "-100004")
  _internals.reset()
})

test("workbuddy turing: 可信域 WorkBuddyTuringSdk 的整数错误码原样透出", async () => {
  _internals.reset()
  _internals.setTestTokenSource(async () => {
    const err = new Error("sdk failure")
    err.code = 42001
    err.domain = "WorkBuddyTuringSdk"
    throw err
  })
  const h = await withTuringDeviceToken({}, AUTH)
  assert.equal(h["x-device-token-error"], "42001")
  _internals.reset()

  _internals.setTestTokenSource(async () => {
    const err = new Error("non-integer")
    err.code = 1.5
    err.domain = "WorkBuddyTuringSdk"
    throw err
  })
  const h2 = await withTuringDeviceToken({}, AUTH)
  assert.equal(h2["x-device-token-error"], "-100005", "非整数/非数字码回落到客户端失败")
  _internals.reset()
})

test("workbuddy turing: token 优先于 error——刷新失败仍用缓存的旧 token", async () => {
  _internals.reset()
  _internals.setTestTokenSource(async () => "v3:first")
  const h1 = await withTuringDeviceToken({}, AUTH)
  assert.equal(h1["x-device-token"], "v3:first")
  _internals.setTestTokenSource(async () => {
    throw new Error("refresh failed")
  })
  await _internals.refresh()
  const raw = _internals.raw()
  assert.equal(raw.error, "-100005", "刷新失败记下错误码")
  assert.equal(raw.token, "v3:first", "旧 token 保留")
  assert.equal(_internals.snapshot().token, "v3:first", "快照 token 优先于 error")
  const h2 = await withTuringDeviceToken({}, AUTH)
  assert.equal(h2["x-device-token"], "v3:first")
  assert.equal(h2["x-device-token-error"], undefined, "有 token 时不发 error 头")
  _internals.reset()
})

test("workbuddy turing: 失败进指数退避，失败计数累加", async () => {
  _internals.reset()
  _internals.setTestTokenSource(async () => "")
  await withTuringDeviceToken({}, AUTH)
  assert.equal(_internals.snapshot().consecutiveFailures, 1)
  await _internals.refresh()
  assert.equal(_internals.snapshot().consecutiveFailures, 2)
  _internals.setTestTokenSource(async () => "v3:recovered")
  await _internals.refresh()
  const raw = _internals.raw()
  assert.equal(raw.consecutiveFailures, 0, "成功一次清零失败计数")
  assert.equal(raw.error, "", "成功清空错误")
  assert.equal(_internals.snapshot().token, "v3:recovered")
  _internals.reset()
})

test("workbuddy turing: buildDeviceRiskHeaders 与官方同形（清洗/截断）", () => {
  const b = _internals.buildDeviceRiskHeaders
  assert.deepEqual(b({ token: " v3:abc\r\n " }), { "x-device-token": "v3:abc" })
  assert.deepEqual(b({ token: "v3:abc", error: "-100005" }), { "x-device-token": "v3:abc" })
  assert.deepEqual(b({ error: "-100004" }), { "x-device-token-error": "-100004" })
  assert.deepEqual(b({ error: "bad\u0001\u4e2dmessage" }), { "x-device-token-error": "badmessage" })
  assert.deepEqual(b({ error: "x".repeat(80) }), { "x-device-token-error": "x".repeat(64) })
  assert.deepEqual(b({}), {})
})

test("workbuddy turing: parseWorkerResult 解析官方 __TURING_RESULT__ 协议", () => {
  const p = _internals.parseWorkerResult
  assert.deepEqual(p('__TURING_RESULT__{"ok":true,"token":"v3:abc"}'), { ok: true, token: "v3:abc" })
  assert.deepEqual(p('  __TURING_RESULT__{"ok":false,"code":"-100004"}  '), { ok: false, code: "-100004" })
  assert.deepEqual(p('__TURING_RESULT__{"ok":false,"code":"-1001"}'), { ok: false, code: "-1001" })
  assert.equal(p("plain log line"), null)
  assert.equal(p('__TURING_RESULT__{"ok":true}'), null, "缺失 token 字段视为无效")
  assert.equal(p('__TURING_RESULT__not-json'), null)
  assert.equal(p(""), null)
})

test("workbuddy turing: worker 环境洗白（丢 CPA_*/DSH_* 宿主变量，只留系统必需项 + worker 协议变量）", () => {
  const prevMark = process.env.CPA_MULTI_TEST_MARK
  const prevDsh = process.env.DSH_HOME
  process.env.CPA_MULTI_TEST_MARK = "1"
  process.env.DSH_HOME = "C:/somewhere"
  try {
    const env = _internals.workerEnv('{"addonPath":"x"}')
    assert.equal(env.ELECTRON_RUN_AS_NODE, "1")
    assert.equal(env.CODEBUDDY_TURING_WORKER, "1")
    assert.equal(env.CODEBUDDY_TURING_WORKER_CONFIG, '{"addonPath":"x"}')
    assert.equal(env.CPA_MULTI_TEST_MARK, undefined, "不带插件宿主私有变量")
    assert.equal(env.DSH_HOME, undefined, "不带 DSH_* 宿主变量")
    assert.equal(env.CPA_MULTI_TURING, undefined)
  } finally {
    if (prevMark === undefined) delete process.env.CPA_MULTI_TEST_MARK
    else process.env.CPA_MULTI_TEST_MARK = prevMark
    if (prevDsh === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDsh
  }
})

test("workbuddy turing: CN 聊天拿不到设备令牌 → 503 turing_token_unavailable + kept，不发上游", async () => {
  _internals.reset()
  _internals.setTestTokenSource(async () => "")
  const prevFetch = globalThis.fetch
  let called = 0
  globalThis.fetch = async () => {
    called += 1
    return new Response("{}", { status: 200 })
  }
  try {
    const { workbuddyPlugin } = await import("../src/providers/workbuddy/index.mjs")
    const hooks = await workbuddyPlugin()({})
    const auth = { access: "AT", metadata: { uid: "u-turing-503", region: "cn", domain: "www.codebuddy.cn" } }
    const loader = await hooks.auth.loader(async () => auth)
    const res = await loader.fetch(`${loader.baseURL}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(res.status, 503)
    assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
    assert.equal((await res.json()).error.code, "turing_token_unavailable")
    assert.equal(called, 0, "令牌不可用时请求不应发到上游")
  } finally {
    globalThis.fetch = prevFetch
    _internals.reset()
  }
})

test("workbuddy turing: fail-open 无设备令牌发出后收到 401（即使 invalid_token）→ kept 不标失效", async () => {
  _internals.reset()
  _internals.setTestTokenSource(async () => "")
  const prevFetch = globalThis.fetch
  const prevFailOpen = process.env.CPA_WORKBUDDY_TURING_FAIL_OPEN
  process.env.CPA_WORKBUDDY_TURING_FAIL_OPEN = "1"
  globalThis.fetch = async () =>
    new Response("", { status: 401, headers: { "www-authenticate": 'Bearer realm="copilot", error="invalid_token"' } })
  try {
    const { workbuddyPlugin } = await import("../src/providers/workbuddy/index.mjs")
    const hooks = await workbuddyPlugin()({})
    const auth = { access: "AT", metadata: { uid: "u-turing-401", region: "cn", domain: "www.codebuddy.cn" } }
    const loader = await hooks.auth.loader(async () => auth)
    const res = await loader.fetch(`${loader.baseURL}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(res.status, 401)
    assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
    assert.equal((await res.json()).error.code, "turing_required_401")
  } finally {
    globalThis.fetch = prevFetch
    if (prevFailOpen === undefined) delete process.env.CPA_WORKBUDDY_TURING_FAIL_OPEN
    else process.env.CPA_WORKBUDDY_TURING_FAIL_OPEN = prevFailOpen
    _internals.reset()
  }
})

test("workbuddy turing: 测试环境默认不触发真实 SDK（token 为空、无 error 头）", async () => {
  _internals.reset()
  assert.equal(await turingDeviceToken(), "")
  const h = await withTuringDeviceToken({}, AUTH)
  assert.equal(h["x-device-token"], undefined)
  assert.equal(h["x-device-token-error"], undefined)
})
