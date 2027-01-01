// workbuddy：错误分流 + 续期 + 额度（假 fetch，不出网）。
//
// 这张表就是「哪个错误死哪个」：模型级只死一个模型，登录级只死一个账号，
// 上游 5xx 一律本地吸收成 503（裸 502 会让宿主直接杀掉整条路由）。

// 测试不许污染用户机器：模型快照等落盘数据全部进临时目录（并发跑多个测试文件时
// 也不会互相踩同一个 ~/.cache/magpie 文件）。
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-test-"))
import test from "node:test"
import assert from "node:assert/strict"

import { workbuddyPlugin } from "../src/providers/workbuddy/index.mjs"
import { resetRateLimits } from "../src/providers/workbuddy/errors.mjs"
import { clearUsageCache } from "../src/providers/workbuddy/usage.mjs"

const AUTH = {
  access: "AT1",
  refresh: "RT1",
  expires: Date.now() + 3600_000,
  metadata: { uid: "100001", enterpriseId: "", nickname: "阿伟", domain: "", region: "cn", loginPlatform: "CLI" },
}

function installFetch(handler) {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    const call = { url, init: init ?? {} }
    calls.push(call)
    return handler(call)
  }
  return { calls, restore: () => (globalThis.fetch = original) }
}

async function chat(fakeAuth = AUTH, body = { model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }] }) {
  const hooks = await workbuddyPlugin()({})
  const loader = await hooks.auth.loader(async () => fakeAuth)
  return loader.fetch(`${loader.baseURL}/chat/completions`, { method: "POST", body: JSON.stringify(body) })
}

const errBody = (code, msg) => JSON.stringify({ code, msg })

test("workbuddy: 11102 模型未注册 → 404 模型级（绝不是 401）", async () => {
  const fake = installFetch(() => new Response(errBody(11102, "model [x] service info not found"), { status: 400 }))
  try {
    const res = await chat()
    assert.equal(res.status, 404)
    const body = await res.json()
    assert.equal(body.error.type, "model_error")
    assert.equal(body.error.code, "model_not_registered")
    assert.match(body.error.message, /11102/)
  } finally {
    fake.restore()
  }
})

test("workbuddy: 401 是真登录失效 → 401（只标记这个账号）", async () => {
  const fake = installFetch(() => new Response('{"code":1001,"msg":"token invalid"}', { status: 401 }))
  try {
    const res = await chat()
    assert.equal(res.status, 401)
    const body = await res.json()
    assert.equal(body.error.code, "sign_in_expired")
  } finally {
    fake.restore()
  }
})

test("workbuddy: 402 积分耗尽 → 401 sign-in（账号级，宿主会退避该账号）", async () => {
  const fake = installFetch(() => new Response('{"code":11140,"msg":"no credits"}', { status: 402 }))
  try {
    const res = await chat()
    assert.equal(res.status, 401)
    assert.equal((await res.json()).error.code, "sign_in_expired")
  } finally {
    fake.restore()
  }
})

test("workbuddy: 裸 401（APISIX HTML，无 invalid_token、无业务码）→ 401 + X-Magpie-Sign-In: kept，不标账号失效", async () => {
  const html =
    "<html><head><title>401 Authorization Required</title></head><body><center><h1>401 Authorization Required</h1></center><hr><center>openresty</center></body></html>"
  const fake = installFetch(() => new Response(html, { status: 401, headers: { "content-type": "text/html" } }))
  try {
    const res = await chat()
    assert.equal(res.status, 401)
    assert.equal(res.headers.get("x-magpie-sign-in"), "kept", "宿主看到 kept 不会把账号标成登录失效")
    const body = await res.json()
    assert.equal(body.error.code, "upstream_bare_401")
    assert.notEqual(body.error.code, "sign_in_expired")
    assert.match(body.error.message, /没有花 refresh token/)
  } finally {
    fake.restore()
  }
})

test("workbuddy: 401 带 WWW-Authenticate: invalid_token → 真登录失效（不是 kept）", async () => {
  const fake = installFetch(
    () => new Response("", { status: 401, headers: { "www-authenticate": 'Bearer realm="copilot", error="invalid_token"' } }),
  )
  try {
    const res = await chat()
    assert.equal(res.status, 401)
    assert.equal(res.headers.get("x-magpie-sign-in"), null)
    assert.equal((await res.json()).error.code, "sign_in_expired")
  } finally {
    fake.restore()
  }
})

test("workbuddy: 11128 渠道风控 / 413 超长 / 裸 403 WAF 都是请求级（400），账号不受罚", async () => {
  resetRateLimits()
  for (const [status, body, code] of [
    [400, errBody(11128, "Illegal API invocation from an unapproved channel"), "channel_risk_control"],
    [413, "", "prompt_too_long"],
    [403, "<html>waf</html>", "waf_blocked"],
    [400, errBody(11115, "prompt is too long"), "prompt_too_long"],
  ]) {
    const fake = installFetch(() => new Response(body, { status }))
    try {
      const res = await chat()
      assert.equal(res.status, 400, `${code} 必须是请求级 400，收到 ${res.status}`)
      assert.equal((await res.json()).error.code, code)
    } finally {
      fake.restore()
    }
  }
})

test("workbuddy: 6004 模型级限流 → 403 + 声明式重置时刻，并在本地快速失败", async () => {
  resetRateLimits()
  const resetMs = Date.now() + 30 * 60_000
  const d = new Date(resetMs + 8 * 3600_000)
  const p = (n) => String(n).padStart(2, "0")
  const stamp = `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(
    d.getUTCMinutes(),
  )}:${p(d.getUTCSeconds())}`
  const msg = `当前模型请求过于频繁，将在 ${stamp} UTC+8 重置，您也可以切换其他模型继续使用`

  const fake = installFetch(() => new Response(errBody(6004, msg), { status: 429 }))
  try {
    const first = await chat()
    assert.equal(first.status, 403, "6004 是模型级，必须 403（不是 429 也不是 401）")
    const body = await first.json()
    assert.equal(body.error.type, "model_error")
    assert.equal(body.error.code, "model_rate_limited")
    assert.match(body.error.message, /UTC\+8/)
    assert.doesNotMatch(body.error.message, /\b429\b/, "文案里不能出现 429，否则宿主会读成账号级配额")
    assert.equal(fake.calls.length, 1)

    // 第二次：本地快速失败，不再打上游
    const second = await chat()
    assert.equal(second.status, 403)
    assert.equal(fake.calls.length, 1, "封窗内的请求不该再打上游")
  } finally {
    fake.restore()
    resetRateLimits()
  }
})

test("workbuddy: 5xx 本地吸收重试，仍失败给 503 + X-Upstream-Status（绝不裸 502）", async () => {
  const fake = installFetch(() => new Response("upstream exploded", { status: 502 }))
  try {
    const res = await chat()
    assert.equal(res.status, 503)
    assert.equal(res.headers.get("x-upstream-status"), "502")
    assert.equal((await res.json()).error.type, "upstream_error")
    assert.equal(fake.calls.length, 3, "应本地重试 2 次（共 3 次上游调用）")
  } finally {
    fake.restore()
  }
})

test("workbuddy: 上游 200 但先发 event:error → 转成真正的错误状态（不是「成功空回答」）", async () => {
  const body = 'event: error\ndata: {"code":11128,"message":"Illegal API invocation from an unapproved channel"}\n\n'
  const fake = installFetch(() => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }))
  try {
    const res = await chat(AUTH, { model: "m", stream: true, messages: [{ role: "user", content: "hi" }] })
    assert.equal(res.status, 400)
    assert.equal((await res.json()).error.code, "channel_risk_control")
  } finally {
    fake.restore()
  }
})

test("workbuddy: 上游 200 但流里一个字都没有 → 400 empty_stream", async () => {
  const fake = installFetch(() => new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } }))
  try {
    const res = await chat(AUTH, { model: "m", stream: true, messages: [{ role: "user", content: "hi" }] })
    assert.equal(res.status, 400)
    assert.equal((await res.json()).error.code, "empty_stream")
  } finally {
    fake.restore()
  }
})

test("workbuddy: 未知路径不硬发上游（404 + 说明），/models 给本地目录", async () => {
  const fake = installFetch(() => {
    throw new Error("should not be called")
  })
  try {
    const hooks = await workbuddyPlugin()({})
    const loader = await hooks.auth.loader(async () => AUTH)

    const unknown = await loader.fetch(`${loader.baseURL}/images/generations`, { method: "POST", body: "{}" })
    assert.equal(unknown.status, 404)

    const listed = await loader.fetch(`${loader.baseURL}/models`, { method: "GET" })
    assert.equal(listed.status, 200)
    const body = await listed.json()
    assert.ok(body.data.length > 0)
    assert.ok(body.data[0].id)
    assert.equal(fake.calls.length, 0, "这两个都不该出网")
  } finally {
    fake.restore()
  }
})

test("workbuddy: refresh 带 X-Refresh-Token 头、合并回 metadata（不丢 uid/region）", async () => {
  const fake = installFetch((call) => {
    assert.ok(call.url.endsWith("/v2/plugin/auth/token/refresh"))
    assert.equal(call.init.headers["x-refresh-token"], "RT1")
    assert.equal(call.init.headers["x-auth-refresh-source"], "workbuddy")
    assert.equal(call.init.headers.authorization, undefined, "续期端点不认 Authorization，别把 access 泄上去")
    return new Response(
      JSON.stringify({ code: 0, data: { accessToken: "AT2", refreshToken: "RT2", expiresIn: 7200, domain: "codebuddy.cn" } }),
      { status: 200 },
    )
  })
  try {
    const hooks = await workbuddyPlugin()({})
    const patch = await hooks.auth.refresh({ ...AUTH, metadata: { ...AUTH.metadata } })
    assert.equal(patch.access, "AT2")
    assert.equal(patch.refresh, "RT2")
    assert.ok(patch.expires > Date.now() + 60 * 60_000)
    assert.equal(patch.metadata.uid, "100001", "refresh 是合并语义，metadata 必须一起回传")
    assert.equal(patch.metadata.region, "cn")
    assert.equal(patch.metadata.domain, "codebuddy.cn")
  } finally {
    fake.restore()
  }
})

test("workbuddy: refresh 被上游明确撤销（12153 + invalid_grant/revoked）→ signIn: expired", async () => {
  const fake = installFetch(
    () =>
      new Response(
        '{"code":12153,"msg":"12153:refresh token failed:idsvc token: invalid_grant: refresh token revoked (http 401)"}',
        { status: 400 },
      ),
  )
  try {
    const hooks = await workbuddyPlugin()({})
    // 用另一个账号身份：续期锁会把「同账号」的成功结果回放 60 秒（那是正确行为），
    // 这里要测的是拒绝路径，必须换 key。
    await assert.rejects(
      () => hooks.auth.refresh({ ...AUTH, metadata: { ...AUTH.metadata, uid: "200002" } }),
      (err) => err.signIn === "expired",
    )
  } finally {
    fake.restore()
  }
})

test("workbuddy: refresh 只有 12153、文本没有 invalid_grant/revoked → 不算登录失效（账号保留）", async () => {
  const fake = installFetch(() => new Response('{"code":12153,"msg":"Offline user session not found"}', { status: 400 }))
  try {
    const hooks = await workbuddyPlugin()({})
    await assert.rejects(
      () => hooks.auth.refresh({ ...AUTH, metadata: { ...AUTH.metadata, uid: "200003" } }),
      (err) => err.signIn !== "expired",
    )
  } finally {
    fake.restore()
  }
})

test("workbuddy: 没有 refresh token 时明确不续期（返回 undefined）", async () => {
  const hooks = await workbuddyPlugin()({})
  assert.equal(await hooks.auth.refresh({ access: "AT1", metadata: {} }), undefined)
})

test("workbuddy: usage 走社区 resource-summary，拆成 Credits / Extra credits / Total", async () => {
  clearUsageCache()
  const payload = {
    code: 0,
    data: {
      SubscriptionPackageName: "体验版",
      IsPaidUser: false,
      CreditGroups: [
        { Kind: "plan_base", CycleTotalCapacity: "500", CycleRemainCapacity: "500", CycleUsedCapacity: "0" },
        { Kind: "plan_bonus", CycleTotalCapacity: "0", CycleRemainCapacity: "0", CycleUsedCapacity: "0" },
        { Kind: "benefit", CycleTotalCapacity: "9540", CycleRemainCapacity: "3511.65", CycleUsedCapacity: "6028.35" },
      ],
      Packages: [{ PackageCode: "TCACA_code_007_nzdH5h4Nl0", CycleTotalCapacity: "9540", CycleRemainCapacity: "3511.65", CycleUsedCapacity: "6028.35" }],
      TotalCredits: "4011.65",
    },
  }
  const fake = installFetch((call) => {
    assert.ok(call.url.endsWith("/billing/meter/get-user-resource-summary"))
    assert.equal(call.init.headers["user-agent"], "WorkBuddy/5.14.2")
    assert.equal(call.init.headers["x-product"], "SaaS")
    assert.equal(call.init.headers["x-ide-type"], "WorkBuddy")
    assert.equal(call.init.headers["x-user-id"], "100001")
    assert.equal(call.init.body, "{}")
    return new Response(JSON.stringify(payload), { status: 200 })
  })
  try {
    const hooks = await workbuddyPlugin()({})
    const got = await hooks.auth.usage(async () => AUTH)
    assert.equal(got.plan, "体验版")
    const credits = got.windows.find((w) => w.name === "Credits")
    const extra = got.windows.find((w) => w.name === "Extra credits")
    const total = got.windows.find((w) => w.name === "Total credits")
    assert.ok(credits && extra && total, "三个窗口都要在")
    assert.equal(credits.aside, true)
    assert.equal(credits.used, 0)
    assert.equal(credits.display, "0 / 500")
    assert.equal(extra.aside, true)
    assert.equal(extra.used, 63.19) // 6028.35 / 9540
    assert.equal(total.amount, 6028.35)
    assert.equal(total.limit, 10040)
    assert.equal(total.used, 60.04)
    assert.equal(total.unit, "credits")
  } finally {
    fake.restore()
    clearUsageCache()
  }
})

test("workbuddy: summary 失败时回退旧 /v2 资源包明细", async () => {
  clearUsageCache()
  const legacy = {
    code: 0,
    Response: {
      Data: {
        TotalCount: 2,
        TotalDosage: 0,
        Accounts: [
          { PackageName: "体验包", CycleCapacitySize: 1000, CycleCapacityRemain: 400, CycleCapacityUsed: 600 },
          { PackageName: "签到包", CycleCapacitySize: 500, CycleCapacityRemain: 470, CycleCapacityUsed: 30 },
        ],
      },
    },
  }
  const fake = installFetch((call) => {
    if (call.url.endsWith("/billing/meter/get-user-resource-summary")) return new Response("nope", { status: 500 })
    if (call.url.endsWith("/billing/meter/get-enterprise-user-usage")) return new Response("nope", { status: 500 })
    assert.ok(call.url.endsWith("/v2/billing/meter/get-user-resource"))
    const sent = JSON.parse(call.init.body)
    assert.equal(sent.ProductCode, "p_tcaca")
    assert.deepEqual(sent.Status, [0, 3])
    return new Response(JSON.stringify(legacy), { status: 200 })
  })
  try {
    const hooks = await workbuddyPlugin()({})
    const got = await hooks.auth.usage(async () => AUTH)
    assert.equal(got.plan, "CodeBuddy 积分")
    const main = got.windows.find((w) => w.name === "积分额度")
    assert.ok(main, "必须有主窗口")
    assert.equal(main.limit, 1500)
    assert.equal(main.amount, 630)
    assert.equal(main.used, 42) // 630/1500
    assert.equal(main.unit, "credits")
  } finally {
    fake.restore()
    clearUsageCache()
  }
})

test("workbuddy: usage 接口失败给 error + 空窗口（卡片保留旧值，不判死账号）", async () => {
  clearUsageCache()
  const fake = installFetch(() => new Response("boom", { status: 500 }))
  try {
    const hooks = await workbuddyPlugin()({})
    const got = await hooks.auth.usage(async () => AUTH)
    assert.deepEqual(got.windows, [])
    assert.match(got.error, /额度/)
  } finally {
    fake.restore()
    clearUsageCache()
  }
})