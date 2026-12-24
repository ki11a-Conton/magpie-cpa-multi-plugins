// 每账号并发闸门的回归 —— 逐条对齐 dj 的 concurrency_test.go（zcode 0.3.2）。
//
// Go 版的六个行为锁：每号上限、跨账号隔离、release 幂等、等待超时、等待接手、0=不限流。

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-conc-test-"))

import test from "node:test"
import assert from "node:assert/strict"
import { setTimeout as delay } from "node:timers/promises"
import { acquireAccountSlot, _resetConcurrency, AccountBusy } from "../src/providers/zcode/concurrency.mjs"

/** 临时改并发配置（对齐 Go 的 setConcurrencyForTest）。`t` 是 node:test 的 TestContext。 */
function setConcurrency(t, perAccount, waitMs = 0) {
  const prevA = process.env.ZCODE_MAX_CONCURRENCY
  const prevW = process.env.ZCODE_MAX_CONCURRENCY_WAIT
  process.env.ZCODE_MAX_CONCURRENCY = String(perAccount)
  process.env.ZCODE_MAX_CONCURRENCY_WAIT = String(Math.ceil(waitMs / 1000))
  _resetConcurrency()
  if (t?.after) {
    t.after(() => {
      if (prevA === undefined) delete process.env.ZCODE_MAX_CONCURRENCY
      else process.env.ZCODE_MAX_CONCURRENCY = prevA
      if (prevW === undefined) delete process.env.ZCODE_MAX_CONCURRENCY_WAIT
      else process.env.ZCODE_MAX_CONCURRENCY_WAIT = prevW
      _resetConcurrency()
    })
  }
}

const authOf = (uid) => ({ access: `key-${uid}.secret`, metadata: { uid } })

test("concurrency: 每号 2 并发，第 3 个被挡，释放后能进", async (t) => {
  setConcurrency(t, 2, 0)
  const auth = authOf("u1")

  const r1 = await acquireAccountSlot(auth)
  assert.ok(r1.ok)
  const r2 = await acquireAccountSlot(auth)
  assert.ok(r2.ok)

  const r3 = await acquireAccountSlot(auth)
  assert.ok(!r3.ok, "cap=2 时第 3 个必须被挡")

  r1.release()
  const r4 = await acquireAccountSlot(auth)
  assert.ok(r4.ok, "释放后应该能拿到")
  r2.release()
  r4.release()
})

test("concurrency: 不同账号互不占用名额", async (t) => {
  setConcurrency(t, 1, 0)
  const a = authOf("u1")
  const b = authOf("u2")

  const ra = await acquireAccountSlot(a)
  assert.ok(ra.ok)
  const rb = await acquireAccountSlot(b)
  assert.ok(rb.ok, "a 满了不能挡 b")

  const ra2 = await acquireAccountSlot(a)
  assert.ok(!ra2.ok, "a 仍然满")

  ra.release()
  rb.release()
})

test("concurrency: release 幂等（重复 release 不能多放名额）", async (t) => {
  setConcurrency(t, 1, 0)
  const auth = authOf("u1")

  const r = await acquireAccountSlot(auth)
  assert.ok(r.ok)
  r.release()
  r.release()
  r.release() // 多调无妨

  const r2 = await acquireAccountSlot(auth)
  assert.ok(r2.ok, "第一次释放应该放出 1 个名额")
  const r3 = await acquireAccountSlot(auth)
  assert.ok(!r3.ok, "重复 release 不能凭空多出名额")
  r2.release()
})

test("concurrency: 有等待上限时超时报 busy，而不是永久阻塞", async (t) => {
  setConcurrency(t, 1, 80) // 80ms 等待
  const auth = authOf("u1")
  const r = await acquireAccountSlot(auth)
  assert.ok(r.ok)

  const started = Date.now()
  const second = await acquireAccountSlot(auth)
  assert.ok(!second.ok, "唯一的槽被占着，等待必须超时")
  const elapsed = Date.now() - started
  assert.ok(elapsed >= 50, `应该真的等了（${elapsed}ms）而不是立刻失败`)
  r.release()
})

test("concurrency: 槽被释放后，等待者应当拿到", async (t) => {
  setConcurrency(t, 1, 5000)
  const auth = authOf("u1")
  const r = await acquireAccountSlot(auth)
  assert.ok(r.ok)

  const got = acquireAccountSlot(auth) // 排队等待
  await delay(80)
  r.release() // 放槽，等待者应立刻接手
  const result = await got
  assert.ok(result.ok, "等待者应在释放后拿到槽")
  result.release()
})

test("concurrency: 上限 0 表示不限流", async (t) => {
  setConcurrency(t, 0, 0)
  const auth = authOf("u1")
  for (let i = 0; i < 10; i++) {
    const r = await acquireAccountSlot(auth)
    assert.ok(r.ok, "cap=0 必须不限流")
    r.release()
  }
})

test("concurrency: wait=0 时满了立刻 busy（不排队）", async (t) => {
  setConcurrency(t, 1, 0)
  const auth = authOf("u1")
  const r = await acquireAccountSlot(auth)
  assert.ok(r.ok)
  const started = Date.now()
  const second = await acquireAccountSlot(auth)
  assert.ok(!second.ok)
  assert.ok(Date.now() - started < 50, "wait=0 必须立刻失败，不等待")
  r.release()
})

test("loader: 并发打满时抛 AccountBusy（宿主换号，账号不记冷却）", async (t) => {
  setConcurrency(t, 1, 0)
  _resetConcurrency()
  const { loaderHook } = await import("../src/providers/zcode/loader.mjs")
  const auth = { access: "key-1.secret-2", metadata: { uid: "u-busy", jwt: "j", provider: "zai", plan: "coding-plan" } }

  const realFetch = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = async () => {
    fetchCalls += 1
    return new Response(JSON.stringify({ choices: [] }), { status: 200, headers: { "content-type": "application/json" } })
  }
  try {
    const loader = await loaderHook()(async () => auth)
    const body = JSON.stringify({ model: "glm-5.3-flash", messages: [{ role: "user", content: "hi" }] })

    // 第一个请求占住并发槽（fetch 返回 200，但槽已释放——所以这里直接占用两次
    // 无法模拟「请求进行中」。改用模拟：第一次请求挂着不返回，第二个请求应 busy。）
    let releaseHeld
    globalThis.fetch = async () => {
      fetchCalls += 1
      await delay(300) // 挂住第一个请求
      return new Response(JSON.stringify({ choices: [] }), { status: 200, headers: { "content-type": "application/json" } })
    }
    const first = loader.fetch("https://api.z.ai/api/coding/paas/v4/chat/completions", { method: "POST", body, headers: {} })
    // 第一个请求还在飞，第二个应该立刻 busy
    const secondStarted = Date.now()
    await assert.rejects(
      () => loader.fetch("https://api.z.ai/api/coding/paas/v4/chat/completions", { method: "POST", body, headers: {} }),
      (err) => err instanceof AccountBusy || /并发已满/.test(String(err?.message)),
      "第二个请求必须 busy",
    )
    const elapsed = Date.now() - secondStarted
    assert.ok(elapsed < 500, `wait=0 时应立刻 busy（${elapsed}ms）`)
    await first // 等第一个完成释放
    assert.ok(fetchCalls >= 1)
  } finally {
    globalThis.fetch = realFetch
  }
})

test("loader: 默认配置是每号 1 并发（dj 的意图：宿主换号而不是插件内排队）", async (t) => {
  delete process.env.ZCODE_MAX_CONCURRENCY
  delete process.env.ZCODE_MAX_CONCURRENCY_WAIT
  _resetConcurrency()
  const { acquireAccountSlot } = await import("../src/providers/zcode/concurrency.mjs")
  const auth = { metadata: { uid: "default-concurrency" } }
  const first = await acquireAccountSlot(auth)
  assert.equal(first.ok, true)
  const second = await acquireAccountSlot(auth)
  assert.equal(second.ok, false, "默认每号 1 并发，第二个请求应拿不到槽")
  first.release()
})
