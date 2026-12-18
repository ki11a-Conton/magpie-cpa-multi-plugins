// Core contract tests. No network, no writes outside the temp dir.
//
// These lock the rules that raise nothing if broken: quota window shapes, error
// classification (which one kills an account vs a model), refresh single-flight,
// SSE plumbing and model capabilities.

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { usageWindow, usage, toIso, QuotaShapeError } from "../src/core/quota.mjs"
import { headerSafe, classifyStatus, jsonResponse, modelError, signInExpired, upstreamError } from "../src/core/errors.mjs"
import { mergeModels } from "../src/core/config.mjs"
import { createRefreshLock } from "../src/core/refresh-lock.mjs"
import { parseSSE, sseEvents, singleShotToSSE, ensureStreamUsage, passThrough } from "../src/core/sse.mjs"
import { resolveAccount, maskPhone, looksLikeIdentifier } from "../src/core/account-name.mjs"
import { accountKey } from "../src/core/store.mjs"
import { configModel, providerModel, configToProvider } from "../src/core/models.mjs"

// Isolate plugin state: a test must never write into the machine's real ~/.cache/magpie.
process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-test-"))

// ── quota ────────────────────────────────────────────────────────────────────

test("quota: a window without used/amount/limit throws (it would be read as text-only)", () => {
  assert.throws(() => usageWindow({ name: "5h" }), QuotaShapeError)
})

test("quota: aside + amount/limit throws (the denominator becomes the balance)", () => {
  assert.throws(() => usageWindow({ name: "bonus", aside: true, amount: 10, limit: 100 }), QuotaShapeError)
})

test("quota: wallet window with used throws", () => {
  assert.throws(() => usageWindow({ name: "credits", balance: 100, used: 5 }), QuotaShapeError)
})

test("quota: vendor-shaped time throws", () => {
  assert.throws(() => usageWindow({ name: "5h", used: 1, resetsAt: "not a date" }), QuotaShapeError)
})

test("quota: textOnly needs a display and rejects shares", () => {
  assert.throws(() => usageWindow({ name: "x", textOnly: true }), QuotaShapeError)
  assert.throws(() => usageWindow({ name: "x", textOnly: true, display: "1", used: 2 }), QuotaShapeError)
  const ok = usageWindow({ name: "x", textOnly: true, display: "剩 1234" })
  assert.equal(ok.used, undefined)
})

test("quota: amount+limit derives a percentage used", () => {
  const w = usageWindow({ name: "credits", amount: 370, limit: 1000, unit: "积分" })
  assert.equal(w.used, 37)
  assert.equal(w.limit, 1000)
})

test("quota: wallet windows are routable, text-only-only usage throws", () => {
  assert.equal(usageWindow({ name: "credits", balance: 6291 }).balance, 6291)
  assert.throws(
    () => usage({ windows: [{ name: "a", textOnly: true, display: "x" }] }),
    QuotaShapeError,
  )
  const u = usage({ plan: "Pro", windows: [{ name: "credits", balance: 1 }] })
  assert.equal(u.plan, "Pro")
  assert.equal(u.windows.length, 1)
})

test("quota: toIso accepts epoch seconds, epoch ms and vendor text", () => {
  assert.equal(toIso(1_700_000_000), new Date(1_700_000_000_000).toISOString())
  assert.equal(toIso(1_700_000_000_000), new Date(1_700_000_000_000).toISOString())
  assert.match(toIso("2026-10-28 23:59:59"), /^2026-10-28T\d{2}:59:59\.000Z$/)
})

// ── errors ───────────────────────────────────────────────────────────────────

test("errors: headerSafe keeps ASCII and percent-encodes everything else", () => {
  assert.equal(headerSafe("plain"), "plain")
  assert.equal(headerSafe("深度求索"), "%E6%B7%B1%E5%BA%A6%E6%B1%82%E7%B4%A2")
  assert.doesNotThrow(() => new Response("x", { headers: { "x-model": headerSafe("hy4（token）") } }))
})

test("errors: a Chinese header value would throw without headerSafe (the reason it exists)", () => {
  assert.throws(() => new Response("x", { headers: { "x-model": "深度求索" } }), TypeError)
})

test("errors: model failures are 403/404, never 401", () => {
  assert.equal(modelError(404, "model_not_found", "x").status, 404)
  assert.equal(modelError(400, "whatever", "x").status, 403)
})

test("errors: upstream 5xx is absorbed as 503 and keeps the original status", async () => {
  const res = upstreamError(502, "upstream_busy", "boom")
  assert.equal(res.status, 503)
  assert.equal(res.headers.get("x-upstream-status"), "502")
})

test("errors: classification separates model-level from sign-in loss", () => {
  assert.equal(classifyStatus(401, "").signIn, true)
  assert.equal(classifyStatus(401, '{"error":"invalid model id"}').modelLevel, true)
  assert.equal(classifyStatus(403, "").modelLevel, true)
  assert.equal(classifyStatus(404, "").modelLevel, true)
  assert.equal(classifyStatus(429, "").retriable, true)
  assert.equal(classifyStatus(503, "").busy, true)
  assert.equal(classifyStatus(500, "").retriable, true)
})

test("errors: signInExpired carries the host flag", () => {
  assert.equal(signInExpired().signIn, "expired")
})

test("errors: jsonResponse is latin-1 safe with non-ASCII headers", async () => {
  const res = jsonResponse({ ok: true }, 200, { "x-note": "已完成" })
  assert.equal(res.headers.get("x-note"), encodeURIComponent("已完成").replace(/%20/g, "%20").slice(0, 0) + "%E5%B7%B2%E5%AE%8C%E6%88%90")
  assert.deepEqual(await res.json(), { ok: true })
})

// ── config merge ─────────────────────────────────────────────────────────────

test("config: the user's fields win, plugin defaults fill the gaps, new models are appended", () => {
  const defaults = {
    a: { id: "a", name: "A", limit: { context: 1000, output: 100 } },
    b: { id: "b", name: "B" },
  }
  const user = { a: { id: "a", name: "My A", limit: { context: 500 } }, c: { id: "c", name: "C" } }
  const merged = mergeModels(defaults, user)
  assert.equal(merged.a.name, "My A")
  assert.equal(merged.a.limit.context, 500)
  assert.equal(merged.a.limit.output, 100) // untouched half survives
  assert.ok(merged.b, "default-only model is appended")
  assert.ok(merged.c, "user-only model is kept")
})

test("config: legacy array form keeps the user's fields", () => {
  const merged = mergeModels({ a: { id: "a", name: "A" } }, [{ id: "a", name: "A2" }])
  assert.equal(merged.a.name, "A2")
})

// ── refresh lock ─────────────────────────────────────────────────────────────

test("refresh: concurrent callers join one renewal (a one-time token is never spent twice)", async () => {
  const lock = createRefreshLock()
  let calls = 0
  const fn = async () => {
    calls += 1
    await new Promise((r) => setTimeout(r, 10))
    return { access: `t${calls}` }
  }
  const [a, b, c] = await Promise.all([lock.run("acct", fn), lock.run("acct", fn), lock.run("acct", fn)])
  assert.equal(calls, 1)
  assert.equal(a.access, "t1")
  assert.equal(b.access, "t1")
  assert.equal(c.access, "t1")
})

test("refresh: a success is replayed briefly, a failure is not", async () => {
  const lock = createRefreshLock({ replayMs: 1000 })
  let n = 0
  const ok = await lock.run("k", async () => ++n)
  assert.equal(ok, 1)
  assert.equal(await lock.run("k", async () => ++n), 1) // replayed
  assert.equal(n, 1)

  let m = 0
  await assert.rejects(lock.run("bad", async () => {
    m += 1
    throw new Error("nope")
  }))
  await assert.rejects(lock.run("bad", async () => {
    m += 1
    throw new Error("nope")
  }))
  assert.equal(m, 2, "a failed renewal must be retried, not replayed")
})

test("refresh: different keys do not block each other", async () => {
  const lock = createRefreshLock()
  const seen = []
  await Promise.all([
    lock.run("a", async () => seen.push("a")),
    lock.run("b", async () => seen.push("b")),
  ])
  assert.deepEqual(seen.sort(), ["a", "b"])
})

// ── http.sleep ───────────────────────────────────────────────────────────────

test("http.sleep: an already-aborted signal returns immediately (no full wait)", async () => {
  const { sleep } = await import("../src/core/http.mjs")
  const controller = new AbortController()
  controller.abort()
  const started = Date.now()
  await sleep(5000, controller.signal)
  assert.ok(Date.now() - started < 50, "pre-aborted signal must not wait the full ms")
})

test("http.sleep: aborting mid-wait resolves early", async () => {
  const { sleep } = await import("../src/core/http.mjs")
  const controller = new AbortController()
  const started = Date.now()
  const p = sleep(5000, controller.signal)
  setTimeout(() => controller.abort(), 20)
  await p
  const elapsed = Date.now() - started
  assert.ok(elapsed < 1000, `abort should cut the wait short (took ${elapsed}ms)`)
})

// ── sse ──────────────────────────────────────────────────────────────────────

test("sse: parseSSE joins multi-line data and skips comments", () => {
  const frames = parseSSE('data: {"a":\ndata: 1}\n\n: keep-alive\n\nevent: x\ndata: [DONE]\n\n')
  assert.equal(frames.length, 2)
  assert.equal(frames[0].data, '{"a":\n1}')
  assert.equal(frames[1].event, "x")
})

test("sse: sseEvents streams frames out of a Response body", async () => {
  const res = new Response('data: {"x":1}\r\n\r\ndata: [DONE]\r\n\r\n')
  const got = []
  for await (const f of sseEvents(res)) got.push(f.data)
  assert.deepEqual(got, ['{"x":1}', "[DONE]"])
})

test("sse: singleShotToSSE turns a completion into chunks plus [DONE]", async () => {
  const res = singleShotToSSE(
    { id: "x", created: 1, choices: [{ message: { role: "assistant", content: "hi" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2 } },
    { model: "m" },
  )
  const text = await res.text()
  assert.match(text, /chat\.completion\.chunk/)
  assert.match(text, /"content":"hi"/)
  assert.match(text, /"prompt_tokens":3/)
  assert.match(text, /data: \[DONE\]/)
})

test("sse: ensureStreamUsage only touches streaming chat bodies", () => {
  const stream = JSON.stringify({ model: "m", messages: [], stream: true })
  const out = ensureStreamUsage(stream)
  assert.equal(out.changed, true)
  assert.equal(JSON.parse(out.body).stream_options.include_usage, true)

  const plain = JSON.stringify({ model: "m", messages: [], stream: false })
  assert.equal(ensureStreamUsage(plain).changed, false)
  assert.equal(ensureStreamUsage("not json").changed, false)
})

test("sse: passThrough keeps the body but drops the declared length", async () => {
  const upstream = new Response("hello", { headers: { "content-length": "5", "content-type": "text/plain" } })
  const wrapped = passThrough(upstream, { "x-note": "ok" })
  assert.equal(wrapped.headers.get("content-length"), null)
  assert.equal(wrapped.headers.get("x-note"), "ok")
  assert.equal(await wrapped.text(), "hello")
})

// ── accounts / store ─────────────────────────────────────────────────────────

test("account: phones are masked, internal ids never become names", () => {
  assert.equal(maskPhone("+86 138 0013 8000"), "138****8000")
  assert.equal(maskPhone("12345"), "")
  assert.equal(looksLikeIdentifier("iam::qoder.cn:user:bob"), true)
  assert.equal(looksLikeIdentifier("1e2d3c4b-1111-2222-3333-444455556666"), true)
  assert.equal(looksLikeIdentifier("阿伟"), false)

  assert.equal(resolveAccount({ phone: "+8613800138000" }).accountId, "138****8000")
  assert.equal(resolveAccount({ name: "iam::x:user:y", urn: "urn:a" }).accountId, "")
  assert.deepEqual(resolveAccount({ name: "阿伟", urn: "urn:a" }), { accountId: "阿伟", uid: "urn:a" })
})

test("store: account keys are filesystem-safe and account-scoped", () => {
  const a = accountKey("a/b:c")
  const b = accountKey("a_b_c")
  assert.ok(!a.includes("/") && !a.includes(":"))
  assert.notEqual(a, b, "sanitised collisions must still differ")
})

// ── models ───────────────────────────────────────────────────────────────────

test("models: config shape uses modalities + tool_call, provider shape uses capabilities + toolcall", () => {
  const cfg = configModel({ id: "m", vision: true, tools: true, context: 200000 })
  assert.deepEqual(cfg.modalities.input, ["text", "image"])
  assert.equal(cfg.tool_call, true)
  assert.equal(cfg.limit.context, 200000)

  const prov = providerModel({ id: "m", url: "https://x/v1", vision: false })
  assert.equal(prov.capabilities.toolcall, false)
  assert.equal(prov.capabilities.input.image, false, "image must be a boolean, never omitted")
  assert.equal(prov.api.id, "m")
  assert.equal(prov.api.url, "https://x/v1")
})

test("models: configToProvider carries vision and api ids across", () => {
  const out = configToProvider(
    { slot: { id: "slot", name: "Slot", modalities: { input: ["text"] }, limit: { context: 10, output: 5 }, apiId: "upstream-id" } },
    { url: "https://x/v1" },
  )
  assert.equal(out.slot.capabilities.input.image, false)
  assert.equal(out.slot.api.id, "upstream-id")
  assert.equal(out.slot.limit.output, 5)
})
