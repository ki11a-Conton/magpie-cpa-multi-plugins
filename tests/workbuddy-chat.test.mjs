// workbuddy：请求改写 + SSE 转换（假 fetch，不出网）。
//
// 锁住的是「静默出错」那几类：
//   · 上游强制 stream=true，body 没改就发 → 400 11101
//   · 上游 tool_choice 是 Go string，对象形态 → 400 11101
//   · max_completion_tokens 上游不认 → 丢弃
//   · 非流式客户端拿到 SSE → SDK 解析失败；流式客户端拿到聚合 JSON → 只有一段

// 测试不许污染用户机器：模型快照等落盘数据全部进临时目录（并发跑多个测试文件时
// 也不会互相踩同一个 ~/.cache/magpie 文件）。
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-test-"))
import test from "node:test"
import assert from "node:assert/strict"

import { workbuddyPlugin } from "../src/providers/workbuddy/index.mjs"

const AUTH = {
  access: "AT1",
  refresh: "RT1",
  expires: Date.now() + 3600_000,
  metadata: { uid: "100001", enterpriseId: "ent-9", nickname: "阿伟", domain: "", region: "cn", loginPlatform: "CLI" },
}

const SSE_BODY = [
  'data: {"id":"up","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}',
  "",
  'data: {"id":"up","choices":[{"index":0,"delta":{"content":"你好"},"finish_reason":null}]}',
  "",
  'data: {"id":"up","choices":[{"index":0,"delta":{"content":"，世界"},"finish_reason":null}]}',
  "",
  'data: {"id":"up","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
  "",
  'data: {"id":"up","choices":[],"usage":{"prompt_tokens":7,"completion_tokens":3}}',
  "",
  "data: [DONE]",
  "",
].join("\n")

/** 假 fetch：记录每次上游调用，按状态码返回。 */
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

async function loaderFor(auth = AUTH) {
  const hooks = await workbuddyPlugin()({})
  const loader = await hooks.auth.loader(async () => auth)
  assert.equal(typeof loader.fetch, "function")
  return loader
}

const url = (loader) => `${loader.baseURL}/chat/completions`

test("workbuddy: 请求打到正确网关，头带 Bearer / X-User-Id / X-Product=SaaS / 会话相关性头", async () => {
  const fake = installFetch(
    () => new Response(SSE_BODY, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  try {
    const loader = await loaderFor()
    await loader.fetch(url(loader), {
      method: "POST",
      body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }] }),
    })
    const call = fake.calls[0]
    assert.equal(call.url, "https://copilot.tencent.com/v2/chat/completions")
    assert.equal(call.init.headers.authorization, "Bearer AT1")
    assert.equal(call.init.headers["x-user-id"], "100001")
    assert.equal(call.init.headers["x-product"], "SaaS")
    assert.equal(call.init.headers["x-enterprise-id"], "ent-9")
    assert.ok(call.init.headers["x-conversation-id"], "必须带会话相关性头（否则 11128）")
    assert.ok(call.init.headers["x-conversation-request-id"])
    assert.ok(call.init.headers["x-conversation-message-id"])
    // 磁盘上的 refresh token 绝不能被聊天请求带走
    assert.equal(call.init.headers["x-refresh-token"], undefined)
  } finally {
    fake.restore()
  }
})

test("workbuddy: body 改写 —— stream 强制 true、max_completion_tokens→max_tokens、developer→system", async () => {
  const fake = installFetch(
    () => new Response(SSE_BODY, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  try {
    const loader = await loaderFor()
    await loader.fetch(url(loader), {
      method: "POST",
      body: JSON.stringify({
        model: "deepseek-v4.1-flash",
        stream: false,
        max_completion_tokens: 1234,
        messages: [
          { role: "developer", content: "be brief" },
          { role: "user", content: "hi" },
        ],
      }),
    })
    const sent = JSON.parse(fake.calls[0].init.body)
    assert.equal(sent.stream, true, "上游拒绝非流式（400 11101）")
    assert.equal(sent.max_tokens, 1234)
    assert.equal(sent.max_completion_tokens, undefined)
    assert.equal(sent.messages[0].role, "system", "上游不认 developer 角色（判 11128）")
  } finally {
    fake.restore()
  }
})

test("workbuddy: tool_choice 对象归一成字符串；none 连 tools 一起删", async () => {
  const fake = installFetch(
    () => new Response(SSE_BODY, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  try {
    const loader = await loaderFor()
    const tools = [{ type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } }]

    await loader.fetch(url(loader), {
      method: "POST",
      body: JSON.stringify({
        model: "m",
        messages: [{ role: "user", content: "x" }],
        tools,
        tool_choice: { type: "function", function: { name: "read" } },
      }),
    })
    assert.equal(JSON.parse(fake.calls[0].init.body).tool_choice, "read")

    await loader.fetch(url(loader), {
      method: "POST",
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "x" }], tools, tool_choice: "none" }),
    })
    const second = JSON.parse(fake.calls[1].init.body)
    assert.equal(second.tool_choice, undefined)
    assert.equal(second.tools, undefined, "tool_choice=none 的唯一可靠实现是删掉 tools")
  } finally {
    fake.restore()
  }
})

test("workbuddy: 流式请求 → OpenAI SSE（保留正文、补 finish、末尾 usage 与 [DONE]）", async () => {
  const fake = installFetch(
    () => new Response(SSE_BODY, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  try {
    const loader = await loaderFor()
    const res = await loader.fetch(url(loader), {
      method: "POST",
      body: JSON.stringify({ model: "deepseek-v4.1-flash", stream: true, messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(res.status, 200)
    assert.match(res.headers.get("content-type"), /event-stream/)
    const text = await res.text()

    assert.match(text, /你好/)
    assert.match(text, /"model":"deepseek-v4.1-flash"/)
    assert.match(text, /"finish_reason":"stop"/)
    assert.match(text, /"prompt_tokens":7/)
    assert.match(text, /data: \[DONE\]/)
    // 上游的 id 被换成本地的，模型名以客户端请求的为准
    assert.doesNotMatch(text, /"id":"up"/)
  } finally {
    fake.restore()
  }
})

test("workbuddy: 非流式请求 → 聚合成 chat.completion（正文拼完整、finish 与 usage 都在）", async () => {
  const fake = installFetch(
    () => new Response(SSE_BODY, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  try {
    const loader = await loaderFor()
    const res = await loader.fetch(url(loader), {
      method: "POST",
      body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.object, "chat.completion")
    assert.equal(body.choices[0].message.content, "你好，世界")
    assert.equal(body.choices[0].message.role, "assistant")
    assert.equal(body.choices[0].finish_reason, "stop")
    assert.equal(body.usage.prompt_tokens, 7)
    assert.equal(body.usage.completion_tokens, 3)
  } finally {
    fake.restore()
  }
})

test("workbuddy: 工具调用 delta 按 index 合并成完整 tool_calls", async () => {
  const frames = [
    'data: {"choices":[{"index":0,"delta":{"role":"assistant"}}]}',
    "",
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"read","arguments":"{\\"pa"}}]}}]}',
    "",
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"th\\":\\"a.txt\\"}"}}]}}]}',
    "",
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
    "",
    "data: [DONE]",
    "",
  ].join("\n")
  const fake = installFetch(() => new Response(frames, { status: 200, headers: { "content-type": "text/event-stream" } }))
  try {
    const loader = await loaderFor()
    const res = await loader.fetch(url(loader), {
      method: "POST",
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }),
    })
    const body = await res.json()
    const call = body.choices[0].message.tool_calls[0]
    assert.equal(call.id, "c1")
    assert.equal(call.function.name, "read")
    assert.deepEqual(JSON.parse(call.function.arguments), { path: "a.txt" })
    assert.equal(body.choices[0].finish_reason, "tool_calls")
  } finally {
    fake.restore()
  }
})

test("workbuddy: Intl 账号的 body 首条必须是 system（网关校验位置，不是存在）", async () => {
  const intlAuth = { ...AUTH, metadata: { ...AUTH.metadata, region: "intl", domain: "codebuddy.ai" } }
  const fake = installFetch(
    () => new Response(SSE_BODY, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  try {
    const loader = await loaderFor(intlAuth)
    await loader.fetch(url(loader), {
      method: "POST",
      body: JSON.stringify({
        model: "hy4-preview",
        messages: [
          { role: "user", content: "先用户" },
          { role: "system", content: "后 system" },
        ],
      }),
    })
    const call = fake.calls[0]
    assert.match(call.url, /^https:\/\/www\.codebuddy\.ai\/v2\/chat\/completions$/)
    const sent = JSON.parse(call.init.body)
    assert.equal(sent.messages[0].role, "system", "首条不是 system 会被 11128")
    assert.equal(call.init.headers["x-requested-with"], undefined, "Intl 聊天头不能带 X-Requested-With")
    assert.equal(call.init.headers["x-ide-type"], "IDE")
  } finally {
    fake.restore()
  }
})

test("workbuddy: 上游 system 消息里的被封杀模板串会被换成安全变体", async () => {
  const fake = installFetch(
    () => new Response(SSE_BODY, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  try {
    const loader = await loaderFor()
    await loader.fetch(url(loader), {
      method: "POST",
      body: JSON.stringify({
        model: "m",
        messages: [
          { role: "system", content: "You are Claude Code, Anthropic's official CLI for Claude. Main branch (you will usually use this for PRs)" },
          { role: "user", content: "hi" },
        ],
      }),
    })
    const sent = JSON.parse(fake.calls[0].init.body)
    assert.doesNotMatch(sent.messages[0].content, /official CLI for Claude/)
    assert.match(sent.messages[0].content, /official CLI tool for Claude/)
    assert.doesNotMatch(sent.messages[0].content, /^Main branch/)
  } finally {
    fake.restore()
  }
})