// ZCode 插件形状 + 请求路径 + 额度 —— 不出网。
//
// 重点锁三件容易静默出错的事：
//   ① 入站签名头必须剥掉（伪造值会让上游验签失败，或让我们的签名被跳过）
//   ② 业务码分流（1113 只死模型、3007 是风控、1006/3012 才是登录失效）
//   ③ 额度单位映射（snake/camel 双拼写、钱包型、0 总量）

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// ⚠ 测试**不许**碰真实的 ~/.cache/magpie：core 的 cacheRoot() 读这个变量，
//   而多个测试文件在无参 `node --test` 下是并发跑的 —— 共用一份模型快照会互相踩，
//   表现成「别人的测试随机失败」。每个文件一个独立临时目录，进程退出就不管了。
process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-zcode-plugin-"))

import test from "node:test"
import assert from "node:assert/strict"

import { zcodePlugin } from "../src/providers/zcode/index.mjs"
import { ZCODE_APP_VERSION } from "../src/providers/zcode/context.mjs"
import { refreshHook } from "../src/providers/zcode/refresh.mjs"
import { usageHook, deviceMidFor, _internals as usageInternals } from "../src/providers/zcode/usage.mjs"
import { errorResponse, businessCodeOf, _internals as loaderInternals } from "../src/providers/zcode/loader.mjs"
import { resolveCodingPlanKey, resolveCodingPlanCredential, _internals as loginInternals } from "../src/providers/zcode/login.mjs"

/** 假 fetch：记录 + 按 handler 返回。 */
function stubFetch(handler) {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input?.url
    calls.push({ url, init })
    return handler({ url, init, call: calls.length })
  }
  return {
    calls,
    restore() {
      globalThis.fetch = original
    },
  }
}

/** 一个「门禁关闭」的网关：让签名 fail-open 成裸请求，测试才确定。 */
const gateOff = ({ url }) => {
  if (String(url).includes("/api/v1/agent/configs")) {
    return new Response(JSON.stringify({ code: 0, data: { codingPlanSignature: { enable: false } } }), { status: 200 })
  }
  return undefined
}

const AUTH = {
  access: "key-1.secret-1",
  refresh: "jwt-1",
  expires: 0,
  metadata: { provider: "zai", plan: "coding-plan", uid: "u-1", jwt: "jwt-1" },
}

// ── config ───────────────────────────────────────────────────────────────────

test("zcode plugin: config 声明 cpa-zcode，12 个模型，vision 只给 GLM-4.6V/5V-Turbo", async () => {
  const hooks = await zcodePlugin()({})
  const cfg = {}
  await hooks.config(cfg)
  const ids = Object.keys(cfg.provider)
  assert.deepEqual(ids, ["cpa-zcode"])
  const prov = cfg.provider["cpa-zcode"]
  assert.equal(prov.name, "CPA ZCode")
  assert.ok(!Array.isArray(prov.models))
  assert.equal(Object.keys(prov.models).length, 12)
  for (const [slot, m] of Object.entries(prov.models)) {
    assert.equal(m.id, slot)
    assert.ok(Array.isArray(m.modalities.input))
    assert.equal(m.toolcall, undefined)
  }
  assert.ok(prov.models["glm-4.6v"].modalities.input.includes("image"))
  assert.ok(prov.models["glm-5v-turbo"].modalities.input.includes("image"))
  assert.ok(!prov.models["glm-5.3"].modalities.input.includes("image"))
  assert.equal(prov.models["glm-5.3"].limit.context, 1_000_000)
})

test("zcode plugin: auth.provider 与 provider.id 一致，钩子齐备", async () => {
  const hooks = await zcodePlugin()({})
  assert.equal(hooks.auth.provider, "cpa-zcode")
  assert.equal(hooks.provider.id, "cpa-zcode")
  for (const k of ["loader", "refresh", "usage"]) assert.equal(typeof hooks.auth[k], "function")
  assert.equal(hooks.auth.methods.length, 2)
})

// ── 登录形状 ─────────────────────────────────────────────────────────────────

test("zcode login: 两个方式都返回带 callback 的对象（形状检查会不带参数调一次）", async () => {
  const hooks = await zcodePlugin()({})
  const stub = stubFetch(() => new Response(JSON.stringify({ code: 0, data: { flow_id: "f1", authorize_url: "https://zcode.z.ai/app/oauth/login?x=1", poll_token: "p1", poll_interval_sec: 1 } }), { status: 200 }))
  try {
    for (const m of hooks.auth.methods) {
      const res = await m.authorize()
      assert.equal(typeof res.callback, "function")
      assert.ok(res.url)
    }
  } finally {
    stub.restore()
  }
})

test("zcode login: init 失败也返回可用对象（callback 里会重试）", async () => {
  const hooks = await zcodePlugin()({})
  const stub = stubFetch(() => new Response("boom", { status: 500 }))
  try {
    const res = await hooks.auth.methods[0].authorize()
    assert.equal(typeof res.callback, "function")
    assert.match(res.instructions, /失败/)
  } finally {
    stub.restore()
  }
})

test("zcode login: z/login 的 access_token 信封也能解析成业务 token", async () => {
  const stub = stubFetch(({ url }) => {
    if (String(url).includes("/api/auth/z/login")) {
      return new Response(JSON.stringify({ code: 0, data: { access_token: "biz-token" } }), { status: 200 })
    }
    if (String(url).includes("/api/biz/customer/getCustomerInfo")) {
      return new Response(
        JSON.stringify({ code: 0, data: { organizations: [{ organizationId: "org", projects: [{ projectId: "proj" }] }] } }),
        { status: 200 },
      )
    }
    if (String(url).includes("/api_keys/copy/")) {
      return new Response(JSON.stringify({ code: 0, data: { secretKey: "secret" } }), { status: 200 })
    }
    if (String(url).endsWith("/api_keys")) {
      return new Response(JSON.stringify({ code: 0, data: [{ name: "zcode-api-key", apiKey: "api-key" }] }), { status: 200 })
    }
    throw new Error(`意外请求 ${url}`)
  })
  try {
    assert.equal(await resolveCodingPlanKey("oauth-token", "zai"), "api-key.secret")
  } finally {
    stub.restore()
  }
})

test("zcode login: BigModel copy 业务失败时回退裸 key", async () => {
  const stub = stubFetch(({ url }) => {
    if (String(url).includes("/api/biz/customer/getCustomerInfo")) {
      return new Response(
        JSON.stringify({ code: 0, data: { organizations: [{ organizationId: "org", projects: [{ projectId: "proj" }] }] } }),
        { status: 200 },
      )
    }
    if (String(url).includes("/api_keys/copy/")) {
      return new Response(JSON.stringify({ code: 500, msg: "copy unavailable" }), { status: 200 })
    }
    if (String(url).endsWith("/api_keys")) {
      return new Response(JSON.stringify({ code: 0, data: [{ name: "zcode-api-key", apiKey: "api-key" }] }), { status: 200 })
    }
    throw new Error(`意外请求 ${url}`)
  })
  try {
    assert.equal(await resolveCodingPlanKey("oauth-token", "bigmodel"), "api-key")
  } finally {
    stub.restore()
  }
})

test("zcode login: copy 接口不存在（404）时改用 project access token", async () => {
  const exp = Math.floor(Date.now() / 1000) + 3600
  const stub = stubFetch(({ url, init }) => {
    if (String(url).includes("/api/auth/z/login")) {
      return new Response(JSON.stringify({ code: 0, data: { access_token: "biz-token" } }), { status: 200 })
    }
    if (String(url).includes("/api/biz/customer/getCustomerInfo")) {
      return new Response(
        JSON.stringify({ code: 0, data: { organizations: [{ organizationId: "org", projects: [{ projectId: "proj" }] }] } }),
        { status: 200 },
      )
    }
    if (String(url).includes("/api_keys/copy/")) {
      return new Response(
        JSON.stringify({ code: 404, msg: "接口不存在: /v1/organization/org/projects/proj/api_keys/copy/api-key" }),
        { status: 200 },
      )
    }
    if (String(url).endsWith("/api_keys/api-key/access_tokens")) {
      assert.equal(init.headers.authorization, "Bearer biz-token")
      const body = JSON.parse(init.body)
      assert.equal(body.clientType, "zcode")
      assert.ok(body.clientVersion, "要带 clientVersion")
      return new Response(JSON.stringify({ code: 0, data: { accessToken: "pt-token", expiresAt: exp, expiresIn: 3600 } }), { status: 200 })
    }
    if (String(url).endsWith("/api_keys")) {
      return new Response(JSON.stringify({ code: 0, data: [{ name: "zcode-api-key", apiKey: "api-key" }] }), { status: 200 })
    }
    throw new Error(`意外请求 ${url}`)
  })
  try {
    const cred = await resolveCodingPlanCredential("oauth-token", "zai")
    assert.equal(cred.chatKey, "pt-token")
    assert.equal(cred.mode, "project-token")
    assert.equal(cred.expires, exp * 1000)
    assert.equal(cred.metadata.apiKeyId, "api-key")
    assert.equal(cred.metadata.orgId, "org")
    assert.equal(cred.metadata.projId, "proj")
    assert.equal(cred.metadata.baseToken, "biz-token")
    assert.equal(await resolveCodingPlanKey("oauth-token", "zai"), "pt-token")
  } finally {
    stub.restore()
  }
})

test("zcode login: 代理偶发 EPROTO/TLS 失败时会重试业务请求", async () => {
  let customerCalls = 0
  const stub = stubFetch(({ url }) => {
    if (String(url).includes("/api/auth/z/login")) {
      return new Response(JSON.stringify({ code: 0, data: { access_token: "biz-token" } }), { status: 200 })
    }
    if (String(url).includes("/api/biz/customer/getCustomerInfo")) {
      customerCalls++
      if (customerCalls === 1) {
        const err = new Error("EPROTO: The TLS handshake failed. Does the server speak TLS on this port?")
        err.code = "EPROTO"
        throw err
      }
      return new Response(
        JSON.stringify({ code: 0, data: { organizations: [{ organizationId: "org", projects: [{ projectId: "proj" }] }] } }),
        { status: 200 },
      )
    }
    if (String(url).includes("/api_keys/copy/")) {
      return new Response(JSON.stringify({ code: 0, data: { secretKey: "secret" } }), { status: 200 })
    }
    if (String(url).endsWith("/api_keys")) {
      return new Response(JSON.stringify({ code: 0, data: [{ name: "zcode-api-key", apiKey: "api-key" }] }), { status: 200 })
    }
    throw new Error(`意外请求 ${url}`)
  })
  try {
    assert.equal(await resolveCodingPlanKey("oauth-token", "zai"), "api-key.secret")
    assert.equal(customerCalls, 2, "第一次 EPROTO 后应重试成功")
  } finally {
    stub.restore()
  }
})

test("zcode login: project-token 账号的 auth 带续期字段，refresh 会重新申请令牌", async () => {
  const cred = await loginInternals.authOf({
    chatKey: "pt-old",
    jwt: "jwt-1",
    provider: "zai",
    plan: "coding-plan",
    uid: "u-1",
    credential: {
      mode: "project-token",
      expires: Date.now() + 60_000,
      metadata: { apiKeyId: "api-key", orgId: "org", projId: "proj", baseToken: "biz-token" },
    },
  })
  assert.equal(cred.access, "pt-old")
  assert.equal(cred.metadata.credentialMode, "project-token")
  assert.equal(cred.metadata.apiKeyId, "api-key")
  assert.equal(cred.metadata.orgId, "org")
  assert.ok(cred.expires > Date.now())

  const exp2 = Math.floor(Date.now() / 1000) + 7200
  const stub = stubFetch(({ url, init }) => {
    assert.ok(String(url).endsWith("/api_keys/api-key/access_tokens"))
    assert.equal(init.headers.authorization, "Bearer biz-token")
    return new Response(JSON.stringify({ code: 0, data: { accessToken: "pt-new", expiresAt: exp2 } }), { status: 200 })
  })
  try {
    const next = await refreshHook()(cred)
    assert.equal(next.access, "pt-new")
    assert.equal(next.expires, exp2 * 1000)
    assert.equal(next.metadata.credentialMode, "project-token")
    assert.equal(next.metadata.baseToken, "biz-token")
    assert.equal(next.metadata.jwt, "jwt-1")
  } finally {
    stub.restore()
  }
})

test("zcode login: poll 的瞬时网络错误按 pending 继续", async () => {
  const stub = stubFetch(() => {
    throw new Error("temporary network failure")
  })
  try {
    const out = await loginInternals.pollCliLogin("flow", "poll")
    assert.equal(out.ready, false)
  } finally {
    stub.restore()
  }
})

test("zcode login: poll status=failed 立即失败而不是等到超时", async () => {
  const stub = stubFetch(() => new Response(JSON.stringify({ code: 0, data: { status: "failed" } }), { status: 200 }))
  try {
    await assert.rejects(loginInternals.pollCliLogin("flow", "poll"), /失败|failed/i)
  } finally {
    stub.restore()
  }
})

// ── 续期 ─────────────────────────────────────────────────────────────────────

test("zcode refresh: 有效账号返回 undefined（plan JWT 无 exp，不假装能续）", async () => {
  assert.equal(await refreshHook()(AUTH), undefined)
})

test("zcode refresh: 没有 access 的账号标记为需要重新登录", async () => {
  await assert.rejects(refreshHook()({}), (err) => err.signIn === "expired")
})

test("zcode refresh: 形如 getter 的调用也认（宿主契约是对象，但不许崩）", async () => {
  assert.equal(await refreshHook()(async () => AUTH), undefined)
})

// ── 业务码分流 ───────────────────────────────────────────────────────────────

test("zcode errors: 业务码从 error.code / code / biz_code 都能抠出来", () => {
  assert.equal(businessCodeOf(JSON.stringify({ error: { code: 1113 } })), 1113)
  assert.equal(businessCodeOf(JSON.stringify({ code: "3007" })), 3007)
  assert.equal(businessCodeOf(JSON.stringify({ biz_code: 1006 })), 1006)
  assert.equal(businessCodeOf("not json"), 0)
  assert.equal(businessCodeOf(JSON.stringify({ ok: true })), 0)
})

test("zcode errors: 1113（没有资源包）只死模型，给 403", async () => {
  const res = errorResponse(429, JSON.stringify({ error: { code: 1113, message: "Insufficient balance or no resource package" } }))
  assert.equal(res.status, 403)
  assert.equal((await res.json()).error.code, "zcode_no_resource_package")
})

test("zcode errors: 1006 / 3012 是真登录失效 → 抛 signInExpired", () => {
  assert.throws(() => errorResponse(401, JSON.stringify({ code: 1006 })), (err) => err.signIn === "expired")
  assert.throws(() => errorResponse(403, JSON.stringify({ code: 3012 })), (err) => err.signIn === "expired")
})

test("zcode errors: 3007 安全校验 → 503 且原始码可查（不登出、不怪模型）", async () => {
  const res = errorResponse(403, JSON.stringify({ code: 3007, msg: "verify required" }))
  assert.equal(res.status, 503)
  assert.equal(res.headers.get("x-upstream-status"), "403")
})

test("zcode errors: 1312 过载 → 503（可重试）", () => {
  const res = errorResponse(503, JSON.stringify({ code: 1312 }))
  assert.equal(res.status, 503)
})

test("zcode errors: 1261 上下文超限 → 403 模型级", async () => {
  const res = errorResponse(400, JSON.stringify({ code: 1261 }))
  assert.equal(res.status, 403)
  assert.equal((await res.json()).error.type, "model_error")
})

test("zcode errors: 3001 参数错误 → 模型级，不要毒化账号", async () => {
  const res = errorResponse(400, JSON.stringify({ code: 3001 }))
  assert.equal(res.status, 403)
  assert.equal((await res.json()).error.type, "model_error")
})

test("zcode errors: 未知 4xx 也给 403 而不是 500", async () => {
  const res = errorResponse(418, "whatever")
  assert.equal(res.status, 403)
})

test("zcode errors: 未知 5xx → 503 + X-Upstream-Status", () => {
  const res = errorResponse(502, "bad gateway")
  assert.equal(res.status, 503)
  assert.equal(res.headers.get("x-upstream-status"), "502")
})

test("zcode errors: 裸 401 → 登录失效", () => {
  assert.throws(() => errorResponse(401, "unauthorized"), (err) => err.signIn === "expired")
})

test("zcode errors: 401 但明确是模型错误 → 403 模型级", async () => {
  const res = errorResponse(401, "unsupported model")
  assert.equal(res.status, 403)
  assert.equal((await res.json()).error.type, "model_error")
})

// ── loader ───────────────────────────────────────────────────────────────────

test("zcode loader: 未登录返回 {}", async () => {
  assert.deepEqual(await (await zcodePlugin()({})).auth.loader(async () => ({})), {})
})

test("zcode loader: 补全请求加上身份/追溯/鉴权头，并剥掉入站签名头", async () => {
  const stub = stubFetch((ctx) => {
    const g = gateOff(ctx)
    if (g) return g
    return new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } })
  })
  try {
    const loader = await (await zcodePlugin()({})).auth.loader(async () => AUTH)
    assert.equal(loader.baseURL, "https://api.z.ai/api/coding/paas/v4")
    assert.equal(loader.apiKey, "key-1.secret-1")

    const body = JSON.stringify({ model: "glm-5.3", stream: true, messages: [{ role: "user", content: "hi" }] })
    await loader.fetch(`${loader.baseURL}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        // 伪造的入站签名头：必须被剥掉
        "x-client-sig": "forged",
        "x-session-id": "forged-session",
      },
      body,
    })

    const chat = stub.calls.find((c) => String(c.url).includes("/chat/completions"))
    assert.ok(chat, "应该发出一次补全请求")
    const h = chat.init.headers
    assert.equal(h["X-ZCode-Agent"], "glm", "g6n 身份要带 Agent")
    assert.equal(h["X-Os-Category"] !== undefined, true)
    assert.ok(String(h["User-Agent"]).includes(`ZCode/${ZCODE_APP_VERSION}`))
    assert.ok(String(h["User-Agent"]).includes("ai-sdk/anthropic/3.0.81"), "LLM UA 要带 SDK 后缀")
    assert.equal(h.authorization, "Bearer key-1.secret-1")
    assert.match(h["x-request-id"], /^[0-9a-f-]{36}$/)
    assert.equal(h["x-zcode-session-type"], "main")
    assert.notEqual(h["x-session-id"], "forged-session", "入站 x-session-id 必须被换掉")
    assert.equal(h["x-client-sig"], undefined, "入站伪造签名头必须被剥掉")
    // body 原样透传（不解析、不重写）
    assert.equal(chat.init.body, body)
  } finally {
    stub.restore()
  }
})

test("zcode loader: 非补全请求原样放行", async () => {
  const stub = stubFetch(() => new Response("[]", { status: 200 }))
  try {
    const loader = await (await zcodePlugin()({})).auth.loader(async () => AUTH)
    const res = await loader.fetch("https://api.z.ai/api/coding/paas/v4/models", { method: "GET" })
    assert.equal(res.status, 200)
    assert.equal(stub.calls[0].url, "https://api.z.ai/api/coding/paas/v4/models")
    assert.equal(stub.calls[0].init.headers, undefined)
  } finally {
    stub.restore()
  }
})

test("zcode loader: 成功响应原样返回（不读流）", async () => {
  const stub = stubFetch((ctx) => {
    const g = gateOff(ctx)
    if (g) return g
    return new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } })
  })
  try {
    const loader = await (await zcodePlugin()({})).auth.loader(async () => AUTH)
    const res = await loader.fetch(`${loader.baseURL}/chat/completions`, { method: "POST", body: "{}" })
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true })
  } finally {
    stub.restore()
  }
})

test("zcode loader: 上游 401 → 抛 signInExpired（只标记账号）", async () => {
  const stub = stubFetch((ctx) => {
    const g = gateOff(ctx)
    if (g) return g
    return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 })
  })
  try {
    const loader = await (await zcodePlugin()({})).auth.loader(async () => AUTH)
    await assert.rejects(
      loader.fetch(`${loader.baseURL}/chat/completions`, { method: "POST", body: "{}" }),
      (err) => err.signIn === "expired",
    )
  } finally {
    stub.restore()
  }
})

test("zcode loader: 1113 资源包缺失 → 403 模型级响应（不打死账号）", async () => {
  const stub = stubFetch((ctx) => {
    const g = gateOff(ctx)
    if (g) return g
    return new Response(JSON.stringify({ error: { code: "1113", message: "no resource package" } }), { status: 429 })
  })
  try {
    const loader = await (await zcodePlugin()({})).auth.loader(async () => AUTH)
    const res = await loader.fetch(`${loader.baseURL}/chat/completions`, { method: "POST", body: "{}" })
    assert.equal(res.status, 403)
  } finally {
    stub.restore()
  }
})

test("zcode loader: 两次 VERIFY 后的裸发仍保留 session trace", async () => {
  const auth = { ...AUTH, access: "bare-retry-key" }
  const stub = stubFetch(({ url }) => {
    if (!String(url).includes("/chat/completions")) throw new Error(`意外请求 ${url}`)
    const chatCall = stub.calls.filter((c) => String(c.url).includes("/chat/completions")).length
    if (chatCall <= 2) return new Response(JSON.stringify({ msg: "VERIFY_SIGNATURE_INVALID" }), { status: 401 })
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
  })
  try {
    const loader = await (await zcodePlugin()({})).auth.loader(async () => auth)
    const res = await loader.fetch(`${loader.baseURL}/chat/completions`, { method: "POST", body: "{}" })
    assert.equal(res.status, 200)
    const chats = stub.calls.filter((c) => String(c.url).includes("/chat/completions"))
    assert.equal(chats.length, 3)
    const bare = chats[2].init.headers
    assert.match(bare["x-session-id"] ?? "", /^[0-9a-f-]{36}$/)
    for (const key of Object.keys(bare)) {
      assert.ok(!["x-client-ts", "x-client-sig", "x-client-nonce", "x-app-id", "x-client-pow"].includes(key.toLowerCase()))
    }
  } finally {
    stub.restore()
  }
})

// ── 额度 ─────────────────────────────────────────────────────────────────────

test("zcode usage: deviceMid 由 uid 派生、稳定、形状是 uuid", () => {
  const a = deviceMidFor("u-1")
  assert.equal(a, deviceMidFor("u-1"))
  assert.notEqual(a, deviceMidFor("u-2"))
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/)
})

test("zcode usage: snake/camel 双拼写都认，钱包型与 0 总量分开处理", () => {
  const { balanceWindow } = usageInternals
  const count = balanceWindow({ show_name: "套餐", total_units: 1000, used_units: 250, remaining_units: 750 }, 0)
  assert.equal(count.limit, 1000)
  assert.equal(count.amount, 250)

  const camel = balanceWindow({ show_name: "包", totalUnits: 100, usedUnits: 10 }, 0)
  assert.equal(camel.limit, 100)

  const wallet = balanceWindow({ show_name: "赠金", total_units: 0, remaining_units: 88, unit_type: "积分" }, 1)
  assert.equal(wallet.balance, 88)
  assert.equal(wallet.unit, "积分")

  assert.equal(balanceWindow({ show_name: "空" }, 2), undefined)
})

test("zcode usage: 有 JWT 时按行给窗口并带上岛名", async () => {
  const stub = stubFetch(
    () =>
      new Response(
        JSON.stringify({
          code: 0,
          data: {
            balances: [
              { show_name: "GLM 套餐", total_units: 1000, used_units: 100, unit_type: "积分" },
              { show_name: "活动赠包", total_units: 0, remaining_units: 50, unit_type: "积分" },
            ],
          },
        }),
        { status: 200 },
      ),
  )
  try {
    const out = await usageHook()(async () => AUTH)
    assert.equal(out.windows.length, 2)
    assert.equal(out.windows[0].used, 10)
    assert.equal(out.windows[1].balance, 50)
    assert.match(out.plan, /zai/)
    assert.equal(new URL(stub.calls[0].url).pathname, "/api/v1/zcode-plan/billing/balance")
    // TV 头必须带稳定的 X-Device-Mid（缺了活动网关回 3001）
    assert.equal(stub.calls[0].init.headers["X-Device-Mid"], deviceMidFor("u-1"))
    assert.equal(stub.calls[0].init.headers["X-ZCode-Agent"], undefined, "账务平面不许带 Agent 头")
  } finally {
    stub.restore()
  }
})

test("zcode usage: 没有 plan JWT 直接说明原因（不显示假额度）", async () => {
  const out = await usageHook()(async () => ({ access: "k.s", metadata: {} }))
  assert.deepEqual(out.windows, [])
  assert.match(out.error, /JWT/)
})

test("zcode usage: 接口业务错误给 error 而不是崩", async () => {
  const stub = stubFetch(() => new Response(JSON.stringify({ code: 3001, msg: "bad" }), { status: 200 }))
  try {
    const out = await usageHook()(async () => AUTH)
    assert.deepEqual(out.windows, [])
    assert.match(out.error, /3001/)
  } finally {
    stub.restore()
  }
})

test("zcode usage: Start Plan 待生效额度（plans[].entitlements）不再显示「没有额度包」", async () => {
  // 2026-12-18 21:00 领取后的真实形状：balances=[]，额度在 plans[].entitlements，
  // effective_at=23:00（1797606000）。
  const stub = stubFetch(
    () =>
      new Response(
        JSON.stringify({
          code: 0,
          data: {
            server_time: 1797600351,
            plans: [
              {
                user_plan_id: "upl_1",
                plan_id: "zcode-v3-start-plan-1218-e38c",
                name: "ZAI WEEKEND BUILD",
                status: "active",
                starts_at: 1797598927,
                ends_at: 1797814800,
                entitlements: [
                  {
                    entitlement_id: "ent-1",
                    show_name: "GLM-5.4",
                    grant_units: 100000000,
                    unit_type: "token",
                    effective_at: 1797606000,
                  },
                ],
              },
            ],
            balances: [],
          },
        }),
        { status: 200 },
      ),
  )
  try {
    const out = await usageHook()(async () => AUTH)
    assert.equal(out.error, undefined, "不应再报「上游没有返回任何额度包」")
    assert.equal(out.plan, "ZAI WEEKEND BUILD")
    // 必须有一条可路由窗口（钱包 0），否则 core 会因全是 textOnly 抛错
    const wallet = out.windows.find((w) => w.balance !== undefined)
    assert.ok(wallet, "待生效期间也要有一条 balance 窗口")
    assert.equal(wallet.balance, 0)
    // 待生效窗口：core 会把 textOnly 字段剥掉；文本窗口靠「aside + display 且无 used/balance/amount」识别
    const pending = out.windows.find((w) => w.aside === true && typeof w.display === "string")
    assert.ok(pending, "应有待生效窗口")
    assert.equal(pending.used, undefined)
    assert.equal(pending.balance, undefined)
    assert.match(pending.display, /100,000,000/)
    assert.match(pending.display, /23:00/)
    assert.match(pending.name, /GLM-5\.4/)
    assert.match(pending.name, /ZAI WEEKEND BUILD/)
  } finally {
    stub.restore()
  }
})

test("zcode usage: Start Plan 生效后无 balances 时按 grant 兜底成可路由窗口", async () => {
  const stub = stubFetch(
    () =>
      new Response(
        JSON.stringify({
          code: 0,
          data: {
            server_time: 1797607000, // 已过 effective_at
            plans: [
              {
                user_plan_id: "upl_2",
                plan_id: "zcode-v3-start-plan-1218-e38c",
                name: "ZAI WEEKEND BUILD",
                status: "active",
                starts_at: 1797598927,
                ends_at: 1797814800,
                entitlements: [{ show_name: "GLM-5.4", grant_units: 100000000, unit_type: "token", effective_at: 1797606000 }],
              },
            ],
            balances: [],
          },
        }),
        { status: 200 },
      ),
  )
  try {
    const out = await usageHook()(async () => AUTH)
    const w = out.windows.find((x) => x.name.includes("GLM-5.4"))
    assert.ok(w, "生效后应有可路由窗口")
    assert.equal(w.limit, 100000000)
    assert.equal(w.amount, 0)
    assert.equal(w.used, 0)
    assert.equal(w.until, new Date(1797814800 * 1000).toISOString())
  } finally {
    stub.restore()
  }
})

test("zcode usage: 有 coding-plan balances 时保留 coding 窗口并追加 Start Plan 待生效", async () => {
  const stub = stubFetch(
    () =>
      new Response(
        JSON.stringify({
          code: 0,
          data: {
            server_time: 1797600351,
            plans: [
              {
                user_plan_id: "upl_3",
                plan_id: "zcode-v3-start-plan-1218-e38c",
                name: "ZAI WEEKEND BUILD",
                status: "active",
                starts_at: 1797598927,
                ends_at: 1797814800,
                entitlements: [{ show_name: "GLM-5.4", grant_units: 100000000, unit_type: "token", effective_at: 1797606000 }],
              },
            ],
            balances: [{ show_name: "GLM-5.4", total_units: 3000000, used_units: 0, remaining_units: 3000000 }],
          },
        }),
        { status: 200 },
      ),
  )
  try {
    const out = await usageHook()(async () => AUTH)
    const coding = out.windows.find((w) => w.limit === 3000000)
    assert.ok(coding, "coding-plan 的 balances 窗口要保留")
    const pending = out.windows.find((w) => w.aside === true && typeof w.display === "string")
    assert.ok(pending, "Start Plan 待生效窗口也要在")
    assert.match(out.plan, /coding-plan/)
  } finally {
    stub.restore()
  }
})

// ── 模型目录 ─────────────────────────────────────────────────────────────────

test("zcode models: coding-plan 看到全部 12 个，start-plan 只看到官方那 3 个", async () => {
  const hooks = await zcodePlugin()({})
  const full = await hooks.provider.models({ api: "https://api.z.ai/api/coding/paas/v4" }, { auth: AUTH })
  assert.equal(Object.keys(full).length, 12)
  assert.equal(full["glm-5.3"].api.url, "https://api.z.ai/api/coding/paas/v4")
  assert.equal(typeof full["glm-5.3"].capabilities.input.image, "boolean")

  const start = await hooks.provider.models(
    { api: "https://api.z.ai/api/coding/paas/v4" },
    { auth: { ...AUTH, metadata: { ...AUTH.metadata, plan: "start-plan" } } },
  )
  assert.deepEqual(Object.keys(start).sort(), ["glm-5-turbo", "glm-5.2", "glm-5.3-flash"])
})

test("zcode models: bigmodel 账号的 api.url 指向国内网关", async () => {
  const hooks = await zcodePlugin()({})
  const table = await hooks.provider.models(
    { api: "https://api.z.ai/api/coding/paas/v4" },
    { auth: { ...AUTH, metadata: { ...AUTH.metadata, provider: "bigmodel" } } },
  )
  assert.equal(table["glm-5.3"].api.url, "https://open.bigmodel.cn/api/coding/paas/v4")
})

test("zcode loader: 入站头对象/数组/Headers 三种形态都能摊平", () => {
  const { headerObject } = loaderInternals
  assert.deepEqual(headerObject({ a: "1" }), { a: "1" })
  assert.deepEqual(headerObject([["b", "2"]]), { b: "2" })
  assert.deepEqual(headerObject(new Headers({ c: "3" })), { c: "3" })
  assert.deepEqual(headerObject(undefined), {})
})
