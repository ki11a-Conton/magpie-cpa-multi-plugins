// MiMo provider tests: shapes, lane routing, error classification. No network —
// every outbound call goes through a stub installed on `globalThis.fetch`.

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Isolate plugin state: a test must never write into the machine's real ~/.cache/magpie.
process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-test-"))

import { CpaMimoPlugin } from "../index.mjs"
import { buildChatBody, cleanChunk, cleanStream, cookieLaneSessionFault, credentialOf, loader, laneHeaders } from "../src/providers/mimo/loader.mjs"
import { clientSign, mintCredential, parseServiceLogin, parseSetCookies, PassTokenExpired } from "../src/providers/mimo/exchange.mjs"
import { authOfKey, authOfCookie, methods, pending } from "../src/providers/mimo/login.mjs"
import { isModelAllowlistError, resolveAutoModel, skLaneModelId, buildCookieHeader } from "../src/providers/mimo/context.mjs"
import { usageHook } from "../src/providers/mimo/usage.mjs"

/** Install a fetch stub for the duration of one test body. */
async function withFetch(stub, body) {
  const real = globalThis.fetch
  globalThis.fetch = stub
  try {
    return await body()
  } finally {
    globalThis.fetch = real
  }
}

const keyAuth = {
  access: "sk-test-123",
  metadata: { lane: "key", baseURL: "https://api.xiaomimimo.com/v1", uid: "u1" },
}

const cookieAuth = {
  access: "",
  metadata: {
    lane: "cookie",
    region: "sgp",
    sid: "mimosgp",
    uid: "u2",
    cookies: [
      { name: "serviceToken", value: "stale-ticket", domain: ".xiaomimimo.com", path: "/" },
      { name: "passToken", value: "pt", domain: ".account.xiaomi.com", path: "/" },
      { name: "userId", value: "42", domain: ".account.xiaomi.com", path: "/" },
      { name: "cUserId", value: "c42", domain: ".account.xiaomi.com", path: "/" },
    ],
  },
}

test("mimo: the plugin declares exactly one provider with a non-empty static catalogue", async () => {
  const hooks = await CpaMimoPlugin({})
  const cfg = {}
  await hooks.config(cfg)
  const ids = Object.keys(cfg.provider)
  assert.deepEqual(ids, ["cpa-mimo"])
  const models = cfg.provider["cpa-mimo"].models
  assert.equal(Object.keys(models).length, 3)
  for (const [id, m] of Object.entries(models)) {
    assert.equal(m.id, id)
    assert.deepEqual(m.modalities.input, ["text", "image"], "MiMo is a vision model family")
    assert.equal(m.tool_call, true)
  }
  assert.equal(hooks.auth.provider, "cpa-mimo")
  assert.equal(hooks.provider.id, "cpa-mimo")
})

test("mimo: every login method returns promptly and only waits inside callback", async () => {
  const list = methods()
  assert.ok(list.length >= 2)
  const started = Date.now()
  for (const m of list) {
    const out = await m.authorize()
    assert.ok(out && typeof out === "object")
    assert.equal(typeof out.callback, "function")
    if (m.type === "api") assert.equal(out.opened, true, "paste lanes must not open a browser")
    assert.equal(typeof out.callback, "function")
  }
  // The OAuth lane binds a loopback listener; close it or the test run never ends.
  for (const flow of pending.values()) flow.close()
  pending.clear()
  // Guards "authorize() must not wait for anything". A real wait is minutes, so a
  // generous bound still catches the regression — and a tight one flakes under load.
  assert.ok(Date.now() - started < 3000, "authorize() must not wait on the network or the user")
})

test("mimo: pasting an sk yields a permanent credential (expires 0 → never renewed)", () => {
  const auth = authOfKey({ sk: "sk-abc", uid: "u9" })
  assert.equal(auth.type, "success")
  assert.equal(auth.access, "sk-abc")
  assert.equal(auth.expires, 0)
  assert.equal(auth.metadata.lane, "key")
})

test("mimo: loader is inert without a credential and wired with one", async () => {
  assert.deepEqual(await loader(async () => undefined), {})

  const wired = await loader(async () => keyAuth)
  assert.equal(wired.baseURL, "https://api.xiaomimimo.com/v1")
  assert.equal(wired.apiKey, "sk-test-123")
  assert.equal(typeof wired.fetch, "function")

  const cookieWired = await loader(async () => cookieAuth)
  assert.equal(cookieWired.apiKey, "cookie-lane")
})

test("mimo: model rewriting differs per lane", () => {
  assert.equal(resolveAutoModel("mimo-auto"), "mimo-pro")
  assert.equal(skLaneModelId("mimo-pro"), "mimo-v2.6-pro")
  assert.equal(skLaneModelId("mimo-flash"), "mimo-v2.6-flash")
  assert.equal(skLaneModelId("mimo-v2.6-pro"), "mimo-v2.6-pro", "already versioned ids pass through")

  const keyBody = buildChatBody(JSON.stringify({ model: "mimo-auto", messages: [], user: "me", service_tier: "auto" }), "key")
  const parsed = JSON.parse(keyBody.body)
  assert.equal(parsed.model, "mimo-v2.6-pro")
  assert.equal(parsed.user, undefined, "privacy fields are stripped")
  assert.equal(parsed.service_tier, undefined)

  const cookieBody = buildChatBody(JSON.stringify({ model: "mimo-auto", messages: [] }), "cookie")
  assert.equal(JSON.parse(cookieBody.body).model, "mimo-pro", "cookie lane has no versioned-id rewrite")
})

test("mimo: unparsable bodies are passed through untouched", () => {
  const body = "not json"
  assert.deepEqual(buildChatBody(body, "key"), { body, model: "" })
})

test("mimo: the two lanes produce different header sets", () => {
  const key = laneHeaders(credentialOf(keyAuth))
  assert.equal(key.authorization, "Bearer sk-test-123")
  assert.equal(key["x-mimo-source"], "mimocode-cli")

  const cookie = laneHeaders(credentialOf(cookieAuth))
  assert.equal(cookie.authorization, undefined, "cookie lane must not send Authorization")
  assert.equal(cookie["x-mimo-source"], "mimocode-cli-free")
  assert.match(cookie.cookie, /cUserId=c42/)
})

test("mimo: the chat cookie header follows the bundle order", () => {
  const header = buildCookieHeader(
    [
      { name: "cUserId", value: "c", domain: ".account.xiaomi.com" },
      { name: "serviceToken", value: "st", domain: ".xiaomimimo.com" },
      { name: "userId", value: "u", domain: ".xiaomimimo.com" },
    ],
    "mimosgp",
  )
  // Order matters (measured: a bare serviceToken answers 302, this order answers 200).
  // `<sid>_ph` is absent from the jar here, so it is simply skipped.
  assert.equal(header, "userId=u; serviceToken=st; cUserId=c")

  const withPh = buildCookieHeader(
    [
      { name: "mimosgp_ph", value: "ph", domain: ".xiaomimimo.com" },
      { name: "serviceToken", value: "st", domain: ".xiaomimimo.com" },
      { name: "userId", value: "u", domain: ".xiaomimimo.com" },
    ],
    "mimosgp",
  )
  assert.equal(withPh, "userId=u; serviceToken=st; mimosgp_ph=ph")
})

test("mimo: bootstrap account cookies are never sent upstream without a serviceToken", () => {
  const header = buildCookieHeader(
    [
      { name: "passToken", value: "secret", domain: ".account.xiaomi.com" },
      { name: "userId", value: "account-id", domain: ".account.xiaomi.com" },
      { name: "cUserId", value: "account-cid", domain: ".account.xiaomi.com" },
    ],
    "mimosgp",
  )
  assert.equal(header, "", "the request must bounce cookieless and then mint, not leak account-domain rows")
})

test("mimo: empty tool-call shells are stripped, legal empty content is kept", () => {
  const obj = { choices: [{ delta: { role: "assistant", content: "", tool_calls: [], function_call: null } }] }
  assert.equal(cleanChunk(obj), true)
  assert.equal(obj.choices[0].delta.tool_calls, undefined)
  assert.equal(obj.choices[0].delta.content, "", "content:'' is a legal delta")
})

test("mimo: a streaming body is re-emitted as cleaned SSE with one [DONE]", async () => {
  const frames = [
    'data: {"choices":[{"delta":{"role":"assistant","tool_calls":[]}}]}',
    'data: {"choices":[{"delta":{"content":"hi"}}]}',
    "data: [DONE]",
  ].join("\n\n")
  const upstream = new Response(frames + "\n\n", { headers: { "content-type": "text/event-stream" } })
  const cleaned = cleanStream(upstream)
  const text = await cleaned.text()
  const lines = text.split("\n\n").filter(Boolean)
  assert.equal(lines.filter((l) => l.includes("[DONE]")).length, 1)
  assert.ok(!text.includes('"tool_calls":[]'), "empty tool_calls must not survive")
  assert.ok(text.includes('"content":"hi"'))
})

test("mimo: session faults are recognised", () => {
  assert.equal(cookieLaneSessionFault(401, ""), true)
  assert.equal(cookieLaneSessionFault(302, ""), true)
  assert.equal(cookieLaneSessionFault(200, "text/html; charset=utf-8"), true)
  assert.equal(cookieLaneSessionFault(200, "text/event-stream"), false)
  assert.equal(cookieLaneSessionFault(400, "application/json"), false)
})

test("mimo: the model-allowlist complaint is a model error, not a sign-out", () => {
  assert.equal(isModelAllowlistError("该模型不在当前 Key 的可用模型范围内"), true)
  assert.equal(isModelAllowlistError('model "x" not in your api key model range'), true)
  assert.equal(isModelAllowlistError("unauthorized"), false)
})

test("mimo: a 401 allowlist body becomes 403 model_error", async () => {
  const wired = await loader(async () => keyAuth)
  await withFetch(
    async () => new Response("该模型不在当前 Key 的可用模型范围内", { status: 401 }),
    async () => {
      const res = await wired.fetch("https://api.xiaomimimo.com/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "mimo-pro", messages: [] }),
      })
      assert.equal(res.status, 403)
      const body = await res.json()
      assert.equal(body.error.type, "model_error")
      assert.equal(body.error.code, "model_not_allowed")
    },
  )
})

test("mimo: a real key-lane 401 stays account-level sign-in failure", async () => {
  const wired = await loader(async () => keyAuth)
  await withFetch(
    async () => new Response("unauthorized: token expired", { status: 401 }),
    async () => {
      const res = await wired.fetch("https://api.xiaomimimo.com/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "mimo-pro", messages: [] }),
      })
      assert.equal(res.status, 401, "the host must mark this account for re-login")
      const body = await res.json()
      assert.equal(body.error.code, "signed_out")
      assert.match(JSON.stringify(body), /sign[ _-]?in|token|key/i)
    },
  )
})

test("mimo: a real cookie-lane 401 stays account-level sign-in failure", async () => {
  const expiredCookieAuth = {
    access: "cookie-lane:u-expired",
    metadata: {
      lane: "cookie",
      region: "sgp",
      sid: "mimosgp",
      uid: "u-expired",
      cookies: [{ name: "serviceToken", value: "stale", domain: ".xiaomimimo.com", path: "/" }],
    },
  }
  const wired = await loader(async () => expiredCookieAuth)
  await withFetch(
    async () => new Response("unauthorized: login required", { status: 401 }),
    async () => {
      const res = await wired.fetch("https://mimo-server-sgp.xiaomimimo.com/api/route/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "mimo-pro", messages: [] }),
      })
      assert.equal(res.status, 401, "a dead passToken is not a model failure")
      const body = await res.json()
      assert.equal(body.error.code, "signed_out")
      assert.match(JSON.stringify(body), /sign[ _-]?in|token|key/i)
    },
  )
})

test("mimo: a cookie-lane 401 about the model remains model-level", async () => {
  const modelOnlyAuth = {
    access: "cookie-lane:u-model-only",
    metadata: {
      lane: "cookie",
      region: "sgp",
      sid: "mimosgp",
      uid: "u-model-only",
      cookies: [{ name: "serviceToken", value: "stale", domain: ".xiaomimimo.com", path: "/" }],
    },
  }
  let calls = 0
  const wired = await loader(async () => modelOnlyAuth)
  await withFetch(
    async () => {
      calls += 1
      return new Response("invalid model", { status: 401 })
    },
    async () => {
      const res = await wired.fetch("https://mimo-server-sgp.xiaomimimo.com/api/route/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "mimo-pro", messages: [] }),
      })
      assert.equal(res.status, 403)
      const body = await res.json()
      assert.equal(body.error.type, "model_error")
      assert.equal(body.error.code, "model_unavailable")
      assert.equal(calls, 1, "a model rejection must not trigger a session re-mint")
    },
  )
})

test("mimo: upstream 5xx is absorbed as 503 with the original status kept", async () => {
  const wired = await loader(async () => keyAuth)
  await withFetch(
    async () => new Response("boom", { status: 502 }),
    async () => {
      const res = await wired.fetch("https://api.xiaomimimo.com/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "mimo-pro", messages: [] }),
      })
      assert.equal(res.status, 503)
      assert.equal(res.headers.get("x-upstream-status"), "502")
    },
  )
})

test("mimo: a cookie-lane 401 re-mints the ticket and retries once", async () => {
  const calls = []
  const wired = await loader(async () => cookieAuth)
  await withFetch(
    async (url, init) => {
      calls.push(String(url))
      if (String(url).includes("/pass/serviceLogin")) {
        return new Response('&&&START&&&{"code":0,"ssecurity":"sec","nonce":4341996316119746560,"location":"https://sts.example/x?a=1"}&&&END&&&', { status: 200 })
      }
      if (String(url).includes("sts.example")) {
        const headers = new Headers()
        headers.append("set-cookie", "serviceToken=fresh; Domain=xiaomimimo.com; Path=/")
        return new Response("", { status: 200, headers })
      }
      // chat: first call bounces, second succeeds
      const chatCalls = calls.filter((u) => u.includes("chat/completions")).length
      if (chatCalls === 1) return new Response("", { status: 401 })
      return new Response(JSON.stringify({ id: "x", choices: [] }), { status: 200, headers: { "content-type": "application/json" } })
    },
    async () => {
      const res = await wired.fetch("https://api.xiaomimimo.com/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "mimo-pro", messages: [] }),
      })
      assert.equal(res.status, 200)
      assert.ok(calls.some((u) => u.includes("/pass/serviceLogin")), "it must have re-minted")
    },
  )
})

test("mimo: exchange parses the passport envelope and keeps a 19-digit nonce verbatim", () => {
  const parsed = parseServiceLogin(
    '&&&START&&&{"code":0,"ssecurity":"sec","nonce":4341996316119746560,"location":"https://sts.example/x"}&&&END&&&',
  )
  assert.equal(parsed.nonce, "4341996316119746560", "float64 would round this and break the signature")
  assert.equal(parsed.ssecurity, "sec")

  assert.throws(
    () => parseServiceLogin('&&&START&&&{"code":1020}&&&END&&&'),
    PassTokenExpired,
  )
})

test("mimo: clientSign is base64 of sha1(nonce+ssecurity), and URLSearchParams encodes it exactly once", () => {
  const sign = clientSign("123", "abc")
  // The raw value must NOT be pre-encoded: URLSearchParams does the encoding.
  assert.ok(!sign.includes("%"), "clientSign must return raw base64, not pre-encoded")
  assert.ok(sign.endsWith("="), "sha1 base64 ends with =")

  // The bug this guards against: pre-encoding + URLSearchParams.set = double encoding.
  const u = new URL("https://sts.example/x?a=1")
  u.searchParams.set("clientSign", sign)
  const url = u.toString()
  assert.ok(!url.includes("%25"), "no double encoding (%25 = encoded %)")
  assert.ok(url.includes("clientSign=ehDduSM16SqOGc9aZjJ7lp3PGUk%3D"), "the = is encoded exactly once as %3D")
  assert.equal(u.searchParams.get("clientSign"), sign, "round-trip decodes back to the raw base64")
})

test("mimo: Set-Cookie rows are parsed with the upstream domain default", () => {
  const rows = parseSetCookies(["serviceToken=abc; Domain=xiaomimimo.com; Path=/; Max-Age=3600", "userId=7; Path=/"])
  assert.equal(rows[0].name, "serviceToken")
  assert.equal(rows[0].domain, ".xiaomimimo.com")
  assert.ok(rows[0].expires > 0)
  assert.equal(rows[1].domain, ".xiaomimimo.com", "no Domain attribute → upstream default")
})

test("mimo: mint fails loudly when the passport rejects the session", async () => {
  const cred = { lane: "cookie", region: "", sid: "", cookies: [{ name: "passToken", value: "dead", domain: ".account.xiaomi.com" }] }
  await withFetch(
    async () => new Response('&&&START&&&{"code":1020}&&&END&&&', { status: 200 }),
    async () => {
      await assert.rejects(mintCredential(cred, { regionMode: "cn" }), PassTokenExpired)
    },
  )
})

test("mimo: serviceLogin HTTP 401 is a login failure, not an upstream fault", async () => {
  const cred = { lane: "cookie", region: "", sid: "", cookies: [{ name: "passToken", value: "dead", domain: ".account.xiaomi.com" }] }
  await withFetch(
    async () => new Response("unauthorized", { status: 401 }),
    async () => {
      await assert.rejects(mintCredential(cred, { regionMode: "cn" }), PassTokenExpired)
    },
  )
})

test("mimo: a missing passToken with other bootstrap rows still means re-login", async () => {
  const auth = {
    access: "cookie-lane:u-no-pass",
    metadata: {
      lane: "cookie",
      region: "sgp",
      sid: "mimosgp",
      uid: "u-no-pass",
      cookies: [
        { name: "serviceToken", value: "stale", domain: ".xiaomimimo.com" },
        { name: "userId", value: "42", domain: ".account.xiaomi.com" },
        { name: "cUserId", value: "c42", domain: ".account.xiaomi.com" },
      ],
    },
  }
  let calls = 0
  const wired = await loader(async () => auth)
  await withFetch(
    async () => {
      calls += 1
      return new Response("unauthorized", { status: 401 })
    },
    async () => {
      const res = await wired.fetch("https://mimo-server-sgp.xiaomimimo.com/api/route/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "mimo-pro", messages: [] }),
      })
      assert.equal(res.status, 401)
      assert.equal(calls, 1, "a missing passToken must not be exchanged as if it were present")
    },
  )
})

test("mimo: quota turns the remaining percentage into a routable used window", async () => {
  const hook = usageHook()
  await withFetch(
    async (url) => {
      if (String(url).includes("/user/usage")) {
        return new Response(
          JSON.stringify({ code: 0, data: { percent: 63.4, resetAt: 1790250598, resetDate: "2026-09-24" }, message: "success" }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      return new Response(JSON.stringify({ code: 0, data: { current: { status: "ACTIVE", title: "MiMo GL Plus" } } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    },
    async () => {
      const out = await hook(async () => keyAuth)
      assert.equal(out.plan, "MiMo GL Plus")
      assert.equal(out.windows.length, 1)
      assert.equal(out.windows[0].used, 36.6, "used is the share spent, not the share left")
      assert.ok(out.windows[0].resetsAt, "resetsAt must be ISO")
    },
  )
})

test("mimo: a missing percentage returns an error instead of throwing on text-only windows", async () => {
  const hook = usageHook()
  await withFetch(
    async (url) => {
      if (String(url).includes("/user/usage")) {
        return new Response(JSON.stringify({ code: 0, data: { resetAt: 1790250598, resetDate: "2026-09-24" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      return new Response(JSON.stringify({ code: 0, data: { current: { status: "ACTIVE", title: "MiMo GL Plus" } } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    },
    async () => {
      const out = await hook(async () => keyAuth)
      assert.deepEqual(out.windows, [])
      assert.match(out.error, /百分比/)
    },
  )
})

test("mimo: no active subscription is reported as such, never as a fake percentage", async () => {
  const hook = usageHook()
  await withFetch(
    async () =>
      new Response(JSON.stringify({ code: 0, data: { percent: 0, resetAt: 0, resetDate: null } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    async () => {
      const out = await hook(async () => keyAuth)
      assert.equal(out.error, "无有效订阅")
      assert.deepEqual(out.windows, [])
    },
  )
})

test("mimo: a cookie-lane account carries non-empty access/refresh (an empty refresh is never persisted)", async () => {
  const auth = authOfCookie({
    lane: "cookie",
    uid: "u7",
    region: "sgp",
    sid: "mimosgp",
    cookies: [{ name: "serviceToken", value: "st", domain: ".xiaomimimo.com" }],
  })
  assert.ok(auth.access, "access must be a marker, not an empty string")
  assert.ok(auth.refresh, "an empty refresh makes the host skip persisting the account")
  assert.equal(auth.metadata.lane, "cookie")
  assert.ok(auth.expires > Date.now(), "the ticket is short-lived, so the host may renew it")
})

test("mimo: a freshly minted ticket is remembered per account and reused", async () => {
  const { rememberMint, applyRememberedMint, clearMints } = await import("../src/providers/mimo/mint-cache.mjs")
  clearMints()
  rememberMint({ uid: "u-cache", cookies: [{ name: "serviceToken", value: "fresh", domain: ".xiaomimimo.com" }], region: "cn", sid: "mimopc" })

  const stale = { uid: "u-cache", cookies: [{ name: "serviceToken", value: "stale", domain: ".xiaomimimo.com" }], region: "", sid: "" }
  const merged = applyRememberedMint(stale)
  assert.equal(merged.cookies[0].value, "fresh")
  assert.equal(merged.region, "cn")

  const other = applyRememberedMint({ uid: "someone-else", cookies: [], region: "", sid: "" })
  assert.deepEqual(other.cookies, [], "another account must not inherit this mint")
  clearMints()
})

test("mimo: a region sid is never used as a shared account cache key", async () => {
  const { rememberMint, applyRememberedMint, clearMints } = await import("../src/providers/mimo/mint-cache.mjs")
  clearMints()
  rememberMint({ sid: "mimosgp", region: "sgp", cookies: [{ name: "serviceToken", value: "account-a", domain: ".xiaomimimo.com" }] })
  const accountB = { sid: "mimosgp", region: "sgp", cookies: [{ name: "serviceToken", value: "account-b", domain: ".xiaomimimo.com" }] }
  const merged = applyRememberedMint(accountB)
  assert.equal(merged.cookies[0].value, "account-b", "accounts without uid must not share a service ticket by region")
  clearMints()
})