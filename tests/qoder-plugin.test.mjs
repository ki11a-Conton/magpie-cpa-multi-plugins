// Qoder 插件形状与登录/续期/额度契约 —— 不出网。
//
// 锁的是那些「违反不报错、只静默出错」的规矩：config.models 必须有内容、
// authorize 不许 await 网络、refresh 是合并语义且一次性 token 串行。

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// ⚠ 测试**不许**碰真实的 ~/.cache/magpie：core 的 cacheRoot() 读这个变量，
//   而多个测试文件在无参 `node --test` 下是并发跑的 —— 共用一份模型快照会互相踩，
//   表现成「别人的测试随机失败」。每个文件一个独立临时目录，进程退出就不管了。
process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-qoder-plugin-"))

import test from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import https from "node:https"
import { PassThrough } from "node:stream"

import { qoderPlugin } from "../src/providers/qoder/index.mjs"
import { refreshHook } from "../src/providers/qoder/refresh.mjs"
import { usageHook } from "../src/providers/qoder/usage.mjs"
import { fetchLiveModels, providerModels } from "../src/providers/qoder/models.mjs"
import { machineIdentityFor } from "../src/providers/qoder/protocol.mjs"

/** 假 fetch：任何调用都记下来，默认拒绝（测试不该真的出网）。 */
function stubFetch(handler) {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input?.url
    calls.push({ url, init })
    if (!handler) throw new Error(`测试不该出网：${url}`)
    return handler({ url, init, call: calls.length })
  }
  return {
    calls,
    restore() {
      globalThis.fetch = original
    },
  }
}

/** mock node:https，证明带 body 的 GET 真从 Node HTTP 层写出且不出网。 */
function stubGetBody(handler) {
  const calls = []
  const original = https.request
  https.request = (url, options, callback) => {
    const call = { url: String(url), options, body: "", index: calls.length + 1 }
    calls.push(call)
    const request = new EventEmitter()
    request.write = (chunk) => {
      call.body += String(chunk)
      return true
    }
    request.end = () => {
      const out = handler(call)
      const response = new PassThrough()
      response.statusCode = out.status ?? 200
      response.headers = out.headers ?? {}
      callback(response)
      response.end(out.body ?? "")
    }
    request.setTimeout = (ms) => {
      call.timeoutMs = ms
      return request
    }
    request.destroy = (err) => request.emit("error", err)
    return request
  }
  return {
    calls,
    restore() {
      https.request = original
    },
  }
}

const AUTH = {
  access: "dt-test",
  refresh: "drt-test",
  expires: Date.now() + 3_600_000,
  metadata: { region: "cn", uid: "u-1", nickname: "阿伟", userType: "personal_standard" },
}

// ── config ───────────────────────────────────────────────────────────────────

test("qoder plugin: config 声明一个 provider，未登录也有 15 个模型，键是槽位名", async () => {
  const hooks = await qoderPlugin()({})
  const cfg = {}
  await hooks.config(cfg)
  const ids = Object.keys(cfg.provider)
  assert.equal(ids.length, 1)
  assert.equal(ids[0], "cpa-qoder")

  const prov = cfg.provider["cpa-qoder"]
  assert.equal(prov.name, "CPA Qoder")
  assert.equal(prov.npm, "@ai-sdk/openai-compatible")
  assert.ok(!Array.isArray(prov.models), "模型表必须是对象（数组会被存成下标）")
  assert.equal(Object.keys(prov.models).length, 15)
  for (const [slot, m] of Object.entries(prov.models)) {
    assert.equal(m.id, slot, `槽位 ${slot} 的 id 必须是它自己`)
    assert.ok(Array.isArray(m.modalities.input), "config 形状用 modalities 数组")
    assert.equal(m.toolcall, undefined, "config 形状不能用 toolcall 下划线版")
    assert.equal(m.tool_call, true)
  }
  // Qoder 通道是纯文本：所有模型都必须显式 image: false
  for (const [slot, m] of Object.entries(prov.models)) {
    assert.ok(!m.modalities.input.includes("image"), `${slot} 不该声明视觉能力`)
  }
})

test("qoder plugin: auth.provider 与 provider.id 一致，九个钩子齐备", async () => {
  const hooks = await qoderPlugin()({})
  assert.equal(hooks.auth.provider, "cpa-qoder")
  assert.equal(hooks.provider.id, "cpa-qoder")
  assert.equal(typeof hooks.auth.loader, "function")
  assert.equal(typeof hooks.auth.refresh, "function")
  assert.equal(typeof hooks.auth.usage, "function")
  assert.equal(typeof hooks.provider.models, "function")
  assert.ok(hooks.auth.maxConcurrency > 0)
  assert.ok(hooks.auth.refreshLead > 0)
})

test("qoder plugin: 用户改过的模型字段优先，只补缺（不许重置用户配置）", async () => {
  const hooks = await qoderPlugin()({})
  const cfg = {
    provider: {
      "cpa-qoder": {
        models: { auto: { id: "auto", name: "我的 Auto", limit: { context: 1234 } } },
      },
    },
  }
  await hooks.config(cfg)
  const auto = cfg.provider["cpa-qoder"].models.auto
  assert.equal(auto.name, "我的 Auto")
  assert.equal(auto.limit.context, 1234)
  assert.equal(auto.limit.output, 32768, "用户没改的那半边要补上")
  assert.ok(cfg.provider["cpa-qoder"].models.qmodel, "默认表里的新模型要追加")
})

// ── 登录 ─────────────────────────────────────────────────────────────────────

test("qoder login: 四个方式都立刻返回对象且带 callback（authorize 不出网）", async () => {
  const hooks = await qoderPlugin()({})
  const stub = stubFetch(undefined) // 任何网络调用都会抛
  try {
    assert.equal(hooks.auth.methods.length, 4)
    for (const method of hooks.auth.methods) {
      assert.ok(method.label)
      assert.equal(method.type, "oauth")
      const started = Date.now()
      const res = await method.authorize()
      assert.ok(Date.now() - started < 300, `${method.label} authorize 太慢`)
      assert.equal(typeof res.callback, "function")
    }
  } finally {
    stub.restore()
  }
})

test("qoder login: 设备码 URL 是官方 desktop 形状（CN 省略 redirect_uri，Intl 带 qoder-app://）", async () => {
  const hooks = await qoderPlugin()({})
  const [cn, intl] = hooks.auth.methods
  const cnRes = await cn.authorize()
  const intlRes = await intl.authorize()

  for (const [res, label] of [[cnRes, "cn"], [intlRes, "intl"]]) {
    assert.match(res.url, /\/users\/sign-in\?biz_variant=qoder&oauth_callback=/)
    const decoded = decodeURIComponent(res.url.split("oauth_callback=")[1])
    assert.match(decoded, /\/device\/selectAccounts\?/)
    assert.match(decoded, /challenge_method=S256/)
    assert.match(decoded, /client_id=732aef47-9cf2-46a2-95fe-4cebb5d0d1fa/)
    assert.match(decoded, /challenge=[A-Za-z0-9\-._~]+/)
    assert.match(decoded, /machine_id=[0-9a-f]{32}/, `${label} 的 machine_id 必须是派生身份`)
    assert.match(decoded, /nonce=/)
    if (label === "cn") assert.ok(!decoded.includes("redirect_uri"), "CN 必须省略 redirect_uri")
    else assert.match(decoded, /redirect_uri=qoder-app%3A%2F%2F/)
  }
  assert.ok(cnRes.url.startsWith("https://qoder.cn/"))
  assert.ok(intlRes.url.startsWith("https://qoder.com/"))
})

test("qoder login: PAT 方式在没给输入时不抛（宿主会不带参数调一次）", async () => {
  const hooks = await qoderPlugin()({})
  const patCn = hooks.auth.methods.find((m) => m.label.includes("PAT") && m.label.includes("国内"))
  assert.ok(patCn)
  const res = await patCn.authorize()
  assert.equal(typeof res.callback, "function")
  assert.ok(Array.isArray(patCn.prompts) && patCn.prompts[0].key === "pat")

  // callback 才校验
  await assert.rejects(res.callback(), /请填写 PAT/)
  // 明显不是 PAT 的形状在 authorize 就挡掉
  assert.throws(() => patCn.authorize({ pat: "abc" }), /pt-/)
})

// ── 续期 ─────────────────────────────────────────────────────────────────────

test("qoder refresh: drt- 只走 deviceToken/refresh，且返回合并语义", async () => {
  const stub = stubFetch(({ url }) => {
    if (url.includes("/deviceToken/refresh")) {
      return new Response(JSON.stringify({ token: "dt-new", refresh_token: "drt-new", expires_in: 3_600_000 }), { status: 200 })
    }
    return new Response("{}", { status: 200 }) // userinfo
  })
  try {
    const out = await refreshHook()({ ...AUTH, metadata: { ...AUTH.metadata, uid: "u-refresh-1" } })
    assert.ok(stub.calls[0].url.includes("/deviceToken/refresh"))
    assert.equal(out.access, "dt-new")
    assert.equal(out.refresh, "drt-new")
    assert.ok(out.expires > Date.now(), "expires 必须是未来的毫秒时间戳")
    // metadata 必须跟着回去，否则 COSY 身份立刻变空
    assert.equal(out.metadata.uid, "u-refresh-1")
    assert.equal(out.metadata.region, "cn")
  } finally {
    stub.restore()
  }
})

test("qoder refresh: 有 PAT 的 OAuth 账号也不许走 jobToken（历史事故：会毁掉 OAuth 会话）", async () => {
  const withPat = { ...AUTH, metadata: { ...AUTH.metadata, uid: "u-refresh-2", pat: "pt-abc" } }
  const stub = stubFetch(({ url }) => {
    if (url.includes("/deviceToken/refresh")) {
      return new Response(JSON.stringify({ token: "dt-new", refresh_token: "drt-new" }), { status: 200 })
    }
    return new Response("{}", { status: 200 })
  })
  try {
    await refreshHook()(withPat)
    const urls = stub.calls.map((c) => c.url)
    assert.ok(!urls.some((u) => u.includes("/jobToken/")), "drt- 家族绝不能碰 jobToken 端点")
  } finally {
    stub.restore()
  }
})

test("qoder refresh: jrt- 先续，失败再用 PAT 重换", async () => {
  const auth = { ...AUTH, refresh: "jrt-old", metadata: { ...AUTH.metadata, uid: "u-refresh-3", pat: "pt-abc" } }
  const stub = stubFetch(({ url }) => {
    if (url.includes("/jobToken/refresh")) return new Response("nope", { status: 400 })
    if (url.includes("/jobToken/exchange")) {
      return new Response(JSON.stringify({ token: "jt-new", refresh_token: "jrt-new", expires_in: 86_400_000 }), { status: 200 })
    }
    return new Response("{}", { status: 200 })
  })
  try {
    const out = await refreshHook()(auth)
    assert.equal(out.access, "jt-new")
    assert.equal(out.refresh, "jrt-new")
    assert.ok(stub.calls.some((c) => c.url.includes("/jobToken/exchange")))
  } finally {
    stub.restore()
  }
})

test("qoder refresh: 并发调用只发一次（一次性 refresh_token 不许花两次）", async () => {
  let renewals = 0
  const stub = stubFetch(({ url }) => {
    if (url.includes("/deviceToken/refresh")) {
      renewals += 1
      return new Response(JSON.stringify({ token: "dt-new", refresh_token: "drt-new" }), { status: 200 })
    }
    return new Response("{}", { status: 200 })
  })
  try {
    const hook = refreshHook()
    const same = { ...AUTH, metadata: { ...AUTH.metadata, uid: "u-refresh-4" } }
    const [a, b, c] = await Promise.all([hook(same), hook(same), hook(same)])
    assert.equal(renewals, 1, "同账号并发续期必须合并")
    assert.equal(a.access, "dt-new")
    assert.equal(b.access, "dt-new")
    assert.equal(c.access, "dt-new")
  } finally {
    stub.restore()
  }
})

test("qoder refresh: 上游明确拒绝 → signInExpired（只标记这个账号）", async () => {
  const stub = stubFetch(() => new Response(JSON.stringify({ error: "invalid" }), { status: 401 }))
  try {
    await assert.rejects(
      refreshHook()({ ...AUTH, metadata: { ...AUTH.metadata, uid: "u-refresh-5" } }),
      (err) => err.signIn === "expired",
    )
  } finally {
    stub.restore()
  }
})

// ── 额度 ─────────────────────────────────────────────────────────────────────

test("qoder usage: 基础+赠送池变成两条数量型窗口，套餐名一起给出", async () => {
  const stub = stubFetch(({ url }) => {
    if (url.includes("/quota/usage")) {
      return new Response(
        JSON.stringify({
          userQuota: { total: 1000, used: 250, remaining: 750 },
          addOnQuota: { total: 200, used: 50, remaining: 150 },
        }),
        { status: 200 },
      )
    }
    return new Response(JSON.stringify({ plan_tier_name: "Pro Trial" }), { status: 200 })
  })
  try {
    const out = await usageHook()(async () => AUTH)
    assert.equal(out.plan, "Pro Trial")
    const base = out.windows.find((w) => w.name === "基础额度")
    assert.equal(base.limit, 1000)
    assert.equal(base.used, 25, "used 是百分比")
    const addon = out.windows.find((w) => w.name === "赠送/签到额度")
    assert.equal(addon.used, 25)
  } finally {
    stub.restore()
  }
})

test("qoder usage: 接口挂了要给 error 而不是空窗口数组崩掉", async () => {
  const stub = stubFetch(() => new Response("nope", { status: 502 }))
  try {
    const out = await usageHook()(async () => AUTH)
    assert.deepEqual(out.windows, [])
    assert.equal(typeof out.error, "string")
  } finally {
    stub.restore()
  }
})

test("qoder usage: 未登录直接给 error", async () => {
  const out = await usageHook()(async () => ({}))
  assert.deepEqual(out.windows, [])
  assert.match(out.error, /未登录/)
})

test("qoder usage: 代理偶发 EPROTO 会重试一次（ECONNRESET 同理）", async () => {
  let calls = 0
  const stub = stubFetch(({ url }) => {
    if (url.includes("/quota/usage")) {
      calls++
      if (calls === 1) {
        const err = new Error("EPROTO: The TLS handshake failed. Does the server speak TLS on this port?")
        err.code = "EPROTO"
        throw err
      }
      return new Response(JSON.stringify({ userQuota: { total: 100, used: 10, remaining: 90 } }), { status: 200 })
    }
    return new Response(JSON.stringify({ plan_tier_name: "Free" }), { status: 200 })
  })
  try {
    const out = await usageHook()(async () => AUTH)
    assert.equal(calls, 2)
    assert.equal(out.windows.find((w) => w.name === "基础额度").limit, 100)
  } finally {
    stub.restore()
  }
})

test("qoder usage: 200 但 Free 套餐 0 积分时明确说额度为 0，不误报接口错误", async () => {
  const stub = stubFetch(({ url }) => {
    if (url.includes("/quota/usage")) {
      return new Response(
        JSON.stringify({
          userType: "personal_standard",
          usageType: "credits",
          isQuotaExceeded: true,
          userQuota: { total: 0, used: 0, remaining: 0 },
        }),
        { status: 200 },
      )
    }
    return new Response(JSON.stringify({ plan_tier_name: "Free" }), { status: 200 })
  })
  try {
    const out = await usageHook()(async () => AUTH)
    assert.deepEqual(out.windows, [])
    assert.match(out.error, /没有可用积分/)
    assert.match(out.error, /额度接口正常/)
  } finally {
    stub.restore()
  }
})

// ── 模型目录 ─────────────────────────────────────────────────────────────────

test("qoder models: 实时目录通过 node:https 发出带 body 的 GET（undici 不许 GET body）", async () => {
  const payload = JSON.stringify({
    chat: [
      { key: "qmodel_38max", display_name: "Qwen3.8-Max", enable: true, is_reasoning: true, max_input_tokens: 180000 },
      { key: "disabled", display_name: "X", enable: false },
    ],
  })
  // 保留 fetch stub：旧实现会走这里并成功解析，但下面的 node:https 断言会红；
  // 修复后不得再碰 undici。
  const fetchStub = stubFetch(() => new Response(payload, { status: 200 }))
  const httpStub = stubGetBody(() => ({ status: 200, body: payload }))
  try {
    const rows = await fetchLiveModels(AUTH)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].id, "qmodel_38max")
    assert.equal(rows[0].vision, false)
    assert.equal(rows[0].reasoning, true)
    assert.equal(fetchStub.calls.length, 0, "model/list 不能再走 undici 的 GET+body")
    assert.equal(httpStub.calls.length, 1)
    const call = httpStub.calls[0]
    assert.equal(call.options.method, "GET")
    assert.ok(call.body, "model/list 的签名 body 必须真正写到 socket")
    assert.match(call.url, /\/algo\/api\/v2\/model\/list\?Encode=1/)
    assert.ok(String(call.options.headers.authorization).startsWith("Bearer COSY."))
    assert.ok(!String(call.options.headers.authorization).endsWith(".undefined"))
  } finally {
    httpStub.restore()
    fetchStub.restore()
  }
})

test("qoder models: 实时目录失败 → 落到静态表（不是空表）", async () => {
  const fetchStub = stubFetch(() => new Response("nope", { status: 500 }))
  const httpStub = stubGetBody(() => ({ status: 500, body: "nope" }))
  try {
    const table = await providerModels({ api: "https://x" }, { auth: AUTH })
    assert.ok(Object.keys(table).length >= 15, "至少是静态表的 15 个")
    for (const entry of Object.values(table)) {
      assert.equal(entry.status, "active")
      assert.equal(typeof entry.capabilities.input.image, "boolean", "image 必须显式布尔")
    }
    assert.equal(httpStub.calls.length, 1)
  } finally {
    httpStub.restore()
    fetchStub.restore()
  }
})

test("qoder models: 未登录也返回静态目录（宿主仍能列模型）", async () => {
  const table = await providerModels({ api: "https://x" }, {})
  assert.equal(Object.keys(table).length, 15)
})

test("qoder identity: deviceSignIn 用的 machine_id 是派生身份而不是随机 uuid", async () => {
  const hooks = await qoderPlugin()({})
  const res = await hooks.auth.methods[0].authorize()
  const outer = new URL(res.url)
  const inner = new URL(outer.searchParams.get("oauth_callback"))
  const machineId = inner.searchParams.get("machine_id")
  assert.match(machineId, /^[0-9a-f]{32}$/)
  // 与匿名身份一致（登录前还不知道 uid，源里同样用空 uid 派生）
  assert.equal(machineId, machineIdentityFor("").machineId)
})

test("qoder refresh: drt- 响应缺新 refresh_token 时必须报错，不能保存已花费的旧 token", async () => {
  const stub = stubFetch(() => new Response(JSON.stringify({ token: "dt-new" }), { status: 200 }))
  try {
    await assert.rejects(
      refreshHook()({ ...AUTH, metadata: { ...AUTH.metadata, uid: "u-incomplete-device" } }),
      /refresh_token|token 对|不完整/,
    )
  } finally {
    stub.restore()
  }
})

test("qoder refresh: jrt- 的 200 空响应也应触发 PAT 重换", async () => {
  const auth = { ...AUTH, refresh: "jrt-old", metadata: { ...AUTH.metadata, uid: "u-empty-job", pat: "pt-abc" } }
  const stub = stubFetch(({ url }) => {
    if (url.includes("/jobToken/refresh")) return new Response("{}", { status: 200 })
    if (url.includes("/jobToken/exchange")) {
      return new Response(JSON.stringify({ token: "jt-new", refresh_token: "jrt-new" }), { status: 200 })
    }
    return new Response("{}", { status: 200 })
  })
  try {
    const out = await refreshHook()(auth)
    assert.equal(out.access, "jt-new")
    assert.equal(out.refresh, "jrt-new")
    assert.ok(stub.calls.some((c) => c.url.includes("/jobToken/exchange")))
  } finally {
    stub.restore()
  }
})

test("qoder refresh: 同 uid 的 CN/Intl 账号不能使用同一把续期锁缓存键", async () => {
  let renewals = 0
  const stub = stubFetch(({ url }) => {
    if (url.includes("/deviceToken/refresh")) {
      renewals += 1
      const intl = url.includes("openapi.qoder.sh")
      return new Response(JSON.stringify({ token: intl ? "dt-intl" : "dt-cn", refresh_token: "drt-new" }), { status: 200 })
    }
    return new Response("{}", { status: 200 })
  })
  try {
    const hook = refreshHook()
    const base = { ...AUTH, metadata: { ...AUTH.metadata, uid: "u-cross-region" } }
    const [cn, intl] = await Promise.all([
      hook({ ...base, metadata: { ...base.metadata, region: "cn" } }),
      hook({ ...base, metadata: { ...base.metadata, region: "intl" } }),
    ])
    assert.equal(renewals, 2)
    assert.equal(cn.access, "dt-cn")
    assert.equal(intl.access, "dt-intl")
  } finally {
    stub.restore()
  }
})

test("qoder usage: 专用/组织池是合法 aside 展示窗口，不能让整张额度卡抛错", async () => {
  const stub = stubFetch(({ url }) => {
    if (url.includes("/quota/usage")) {
      return new Response(JSON.stringify({
        userQuota: { total: 1000, used: 250 },
        dedicatedResourcePackages: [{ name: "活动包", total: 100, used: 10 }],
        orgResourcePackage: { total: 200, used: 20 },
      }), { status: 200 })
    }
    return new Response(JSON.stringify({ plan_tier_name: "Pro" }), { status: 200 })
  })
  try {
    const out = await usageHook()(async () => AUTH)
    assert.equal(out.windows.find((w) => w.name === "基础额度").used, 25)
    for (const name of ["活动包", "组织共享额度"]) {
      const w = out.windows.find((item) => item.name === name)
      assert.equal(w.aside, true)
      assert.equal(w.amount, undefined, "core 禁止 aside + amount/limit")
      assert.equal(w.limit, undefined)
      assert.match(w.display, /\d+/)
    }
  } finally {
    stub.restore()
  }
})

test("qoder models: enable 缺失不等于启用（Go 只接受 enable=true）", async () => {
  const payload = JSON.stringify({ chat: [
    { key: "enabled", display_name: "Enabled", enable: true },
    { key: "unknown", display_name: "Unknown" },
  ] })
  const fetchStub = stubFetch(() => new Response(payload, { status: 200 }))
  const httpStub = stubGetBody(() => ({ status: 200, body: payload }))
  try {
    const rows = await fetchLiveModels({ ...AUTH, metadata: { ...AUTH.metadata, uid: "u-enable-shape" } })
    assert.deepEqual(rows.map((row) => row.id), ["enabled"])
  } finally {
    httpStub.restore()
    fetchStub.restore()
  }
})

test("qoder models: Intl 账号的静态/实时条目必须使用 Intl gateway，而不是 config 的 CN api", async () => {
  const intl = { ...AUTH, metadata: { ...AUTH.metadata, uid: "u-intl-url", region: "intl" } }
  const fetchStub = stubFetch(() => new Response("nope", { status: 500 }))
  const httpStub = stubGetBody(() => ({ status: 500, body: "nope" }))
  try {
    const table = await providerModels(
      { api: "https://gateway.qoder.com.cn/algo/api/v2/service/pro/sse" },
      { auth: intl },
    )
    assert.equal(table.auto.api.url, "https://api3.qoder.sh/algo/api/v2/service/pro/sse")
  } finally {
    httpStub.restore()
    fetchStub.restore()
  }
})

test("qoder models: 账号 A 的快照不能成为账号 B 或未登录目录的答案", async () => {
  const accountA = { ...AUTH, metadata: { ...AUTH.metadata, uid: "u-snapshot-a" } }
  const accountB = { ...AUTH, metadata: { ...AUTH.metadata, uid: "u-snapshot-b" } }
  const payload = JSON.stringify({ chat: [{ key: "account-a-only", display_name: "A only", enable: true }] })
  const handler = ({ call }) => call === 1
    ? new Response(payload, { status: 200 })
    : new Response("nope", { status: 500 })
  const fetchStub = stubFetch(handler)
  const httpStub = stubGetBody(({ index }) => index === 1
    ? { status: 200, body: payload }
    : { status: 500, body: "nope" })
  try {
    const a = await providerModels({ api: "https://x" }, { auth: accountA })
    assert.ok(a["account-a-only"])
    const b = await providerModels({ api: "https://x" }, { auth: accountB })
    assert.equal(b["account-a-only"], undefined, "账号 B 必须落自己的快照/静态表")
    const anonymous = await providerModels({ api: "https://x" }, {})
    assert.equal(anonymous["account-a-only"], undefined, "未登录只能看静态表")
  } finally {
    httpStub.restore()
    fetchStub.restore()
  }
})
