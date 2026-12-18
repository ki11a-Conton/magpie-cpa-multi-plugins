// trae：请求改写 + SOLO/Intl SSE 转换 + 谱系分流（假 fetch，不出网）。

// 测试不许污染用户机器：模型快照等落盘数据全部进临时目录（并发跑多个测试文件时
// 也不会互相踩同一个 ~/.cache/magpie 文件）。
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-test-"))
import test from "node:test"
import assert from "node:assert/strict"

import { traePlugin } from "../src/providers/trae/index.mjs"
import { CN } from "../src/providers/trae/context.mjs"

const CN_AUTH = {
  access: "AT1",
  refresh: "RT1",
  expires: Date.now() + 3600_000,
  metadata: { uid: "u-1", variant: "cn", domain: "trae.cn", deviceId: "1234567890123456", machineId: "m1" },
}
const SOLO_AUTH = { ...CN_AUTH, metadata: { ...CN_AUTH.metadata, variant: "solo" } }
const INTL_AUTH = {
  access: "AT2",
  refresh: "RT2",
  expires: Date.now() + 3600_000,
  metadata: { uid: "u-2", variant: "intl", domain: "trae.ai", region: "US" },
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

const sse = (text) => new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } })

const SOLO_SSE = [
  "event:metadata",
  'data:{"session_id":"s1"}',
  "",
  "event:timing_cost",
  'data:{"ttft":120}',
  "",
  "event:output",
  'data:{"response":"你好"}',
  "",
  "event:output",
  'data:{"reasoning_content":"先想一下"}',
  "",
  "event:output",
  'data:{"tool_calls":[{"id":"c1","function_call":{"name":"read","arguments":"{\\"p\\":1}","namespace":"x","partial_arguments":true}}]}',
  "",
  "event:token_usage",
  'data:{"prompt_tokens":21,"completion_tokens":142,"total_tokens":163,"reasoning_tokens":135}',
  "",
  "event:done",
  'data:{"finish_reason":"stop"}',
  "",
].join("\n")

async function loaderFor(auth) {
  const hooks = await traePlugin()({})
  const loader = await hooks.auth.loader(async () => auth)
  return { loader, hooks }
}

const chatUrl = (loader) => `${loader.baseURL}/chat/completions`

test("trae: CN 请求打到 llm_utils_chat，头是 IDE SOLO 那一套", async () => {
  const fake = installFetch(() => sse(SOLO_SSE))
  try {
    const { loader } = await loaderFor(CN_AUTH)
    await loader.fetch(chatUrl(loader), {
      method: "POST",
      body: JSON.stringify({ model: "glm-5.2", stream: true, messages: [{ role: "user", content: "hi" }] }),
    })
    const call = fake.calls[0]
    assert.equal(call.url, "https://trae-api-cn.mchost.guru/api/agent/v3/llm_utils_chat")
    const h = call.init.headers
    assert.equal(h.authorization, "Cloud-IDE-JWT AT1")
    assert.equal(h["x-cloudide-token"], "AT1")
    assert.equal(h["x-ide-token"], "AT1")
    assert.equal(h["x-app-id"], "6eefa01c-1036-4c7e-9ca5-d891f63bfcd8")
    assert.equal(h["x-ide-version"], CN.ideVersion)
    assert.equal(h["x-uid"], "u-1")
    assert.equal(h["x-device-id"], "1234567890123456")
    assert.equal(h["request-traffic-type"], "prod")
    // refresh token 绝不能出现在聊天请求里
    assert.equal(call.init.headers["x-refresh-token"], undefined)
  } finally {
    fake.restore()
  }
})

test("trae: body 是白名单 —— function/config_name/stream 必须对，多余字段全丢", async () => {
  const fake = installFetch(() => sse(SOLO_SSE))
  try {
    const { loader } = await loaderFor(CN_AUTH)
    await loader.fetch(chatUrl(loader), {
      method: "POST",
      body: JSON.stringify({
        model: "glm-5.2",
        stream: false,
        stream_options: { include_usage: true },
        response_format: { type: "json_object" },
        user: "u",
        metadata: { a: 1 },
        reasoning_effort: "auto",
        temperature: 0.3,
        developer: "x",
        messages: [
          { role: "developer", content: "be brief" },
          { role: "user", content: "hi" },
          { role: "assistant", content: null, tool_calls: [{ id: "c0", function: { name: "read", arguments: "{}" } }] },
          { role: "tool", tool_call_id: "c0", content: "ok" },
        ],
      }),
    })
    const sent = JSON.parse(fake.calls[0].init.body)
    assert.equal(sent.function, "solo_work_lite", "llm_utils_chat 只接受这一个 function")
    assert.equal(sent.stream, true)
    assert.equal(sent.config_name, "glm-5.2")
    assert.equal(sent.model, "glm-5.2")
    assert.equal(sent.max_tokens, 1_000_000, "客户端没给就补一个大上限（上游默认截 128k）")
    assert.equal(sent.temperature, 0.3)
    assert.equal(sent.stream_options, undefined)
    assert.equal(sent.response_format, undefined)
    assert.equal(sent.user, undefined)
    assert.equal(sent.metadata, undefined)
    assert.equal(sent.reasoning_effort, undefined, "auto 不下发")
    // developer → system，content 串 → 文本块数组
    assert.equal(sent.messages[0].role, "system")
    assert.deepEqual(sent.messages[0].content, [{ type: "text", text: "be brief" }])
    // assistant 的 tool_calls.function → function_call
    assert.ok(sent.messages[2].tool_calls[0].function_call)
    assert.equal(sent.messages[2].tool_calls[0].function, undefined)
    // 孤儿 tool 结果不会混进来（c0 仍然有效，保留；再测一个真孤儿）
  } finally {
    fake.restore()
  }
})

test("trae: 工具 schema 的 parameters 必须序列化成字符串，tool_choice 对象归一成函数名", async () => {
  const fake = installFetch(() => sse(SOLO_SSE))
  try {
    const { loader } = await loaderFor(CN_AUTH)
    await loader.fetch(chatUrl(loader), {
      method: "POST",
      body: JSON.stringify({
        model: "glm-5.2",
        messages: [{ role: "user", content: "hi" }],
        tools: [{ type: "function", function: { name: "read", parameters: { type: "object", properties: { p: { type: "string" } } } } }],
        tool_choice: { type: "function", function: { name: "read" } },
      }),
    })
    const sent = JSON.parse(fake.calls[0].init.body)
    assert.equal(typeof sent.tools[0].function.parameters, "string", "上游把 parameters 声明成 string")
    assert.deepEqual(JSON.parse(sent.tools[0].function.parameters), { type: "object", properties: { p: { type: "string" } } })
    assert.equal(sent.tool_choice, "read")
  } finally {
    fake.restore()
  }
})

test("trae: 模型名里的 -solo 后缀发上游前剥掉（带后缀必流内 4001）", async () => {
  const fake = installFetch(() => sse(SOLO_SSE))
  try {
    const { loader } = await loaderFor(SOLO_AUTH)
    await loader.fetch(chatUrl(loader), {
      method: "POST",
      body: JSON.stringify({ model: "kimi-k3-solo", messages: [{ role: "user", content: "hi" }] }),
    })
    const sent = JSON.parse(fake.calls[0].init.body)
    assert.equal(sent.config_name, "kimi-k3")
    assert.equal(sent.model, "kimi-k3")
  } finally {
    fake.restore()
  }
})

test("trae: SOLO SSE → OpenAI SSE（正文/思考/工具调用/usage/finish 全部到位）", async () => {
  const fake = installFetch(() => sse(SOLO_SSE))
  try {
    const { loader } = await loaderFor(CN_AUTH)
    const res = await loader.fetch(chatUrl(loader), {
      method: "POST",
      body: JSON.stringify({ model: "glm-5.2", stream: true, messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(res.status, 200)
    assert.match(res.headers.get("content-type"), /event-stream/)
    const text = await res.text()
    assert.match(text, /"content":"你好"/)
    assert.match(text, /"reasoning_content":"先想一下"/)
    assert.match(text, /"name":"read"/)
    assert.doesNotMatch(text, /namespace|partial_arguments/, "上游私货不能透给客户端")
    assert.match(text, /"prompt_tokens":21/)
    assert.match(text, /"reasoning_tokens":135/)
    assert.match(text, /"finish_reason":"stop"/)
    assert.match(text, /data: \[DONE\]/)
    assert.doesNotMatch(text, /event: ?metadata/, "SOLO 的事件名不能出现在 OpenAI 流里")
  } finally {
    fake.restore()
  }
})

test("trae: 非流式请求聚合成 chat.completion（含 reasoning 与 tool_calls）", async () => {
  const fake = installFetch(() => sse(SOLO_SSE))
  try {
    const { loader } = await loaderFor(CN_AUTH)
    const res = await loader.fetch(chatUrl(loader), {
      method: "POST",
      body: JSON.stringify({ model: "glm-5.2", messages: [{ role: "user", content: "hi" }] }),
    })
    const body = await res.json()
    assert.equal(body.object, "chat.completion")
    assert.equal(body.choices[0].message.content, "你好")
    assert.equal(body.choices[0].message.reasoning_content, "先想一下")
    assert.equal(body.choices[0].message.tool_calls[0].function.name, "read")
    assert.deepEqual(JSON.parse(body.choices[0].message.tool_calls[0].function.arguments), { p: 1 })
    assert.equal(body.usage.prompt_tokens, 21)
    assert.equal(body.choices[0].finish_reason, "stop")
  } finally {
    fake.restore()
  }
})

test("trae: 谱系错配 → 403 模型级（CN 凭证收到 -intl 模型，零出网）", async () => {
  const fake = installFetch(() => {
    throw new Error("should not be called")
  })
  try {
    const { loader } = await loaderFor(CN_AUTH)
    const res = await loader.fetch(chatUrl(loader), {
      method: "POST",
      body: JSON.stringify({ model: "claude-sonnet-4-5-intl", messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(res.status, 403)
    const body = await res.json()
    assert.equal(body.error.type, "model_error")
    assert.equal(body.error.code, "variant_mismatch")
    assert.equal(fake.calls.length, 0)
  } finally {
    fake.restore()
  }
})

test("trae: 反向谱系错配（Intl 凭证收到 CN 模型）也是 403 模型级", async () => {
  const fake = installFetch(() => {
    throw new Error("should not be called")
  })
  try {
    const { loader } = await loaderFor(INTL_AUTH)
    const res = await loader.fetch(chatUrl(loader), {
      method: "POST",
      body: JSON.stringify({ model: "glm-5.2", messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(res.status, 403)
    assert.equal((await res.json()).error.code, "variant_mismatch")
    assert.equal(fake.calls.length, 0)
  } finally {
    fake.restore()
  }
})

test("trae: Intl 通道先建 chat_session（body 形状对），再把 plan_item 累积思考拆成增量", async () => {
  const events = [
    "event:plan_item",
    'data:{"id":"i1","thought":"先"}',
    "",
    "event:plan_item",
    'data:{"id":"i1","thought":"先想"}',
    "",
    "event:plan_item",
    'data:{"id":"i2","thought":"再答"}',
    "",
    "event:token_usage",
    'data:{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}',
    "",
    "event:done",
    'data:{"finish_reason":"stop"}',
    "",
  ].join("\n")

  const fake = installFetch((call) => {
    if (call.url.endsWith("/chat_sessions")) {
      return new Response(JSON.stringify({ code: 0, data: { chat_session_id: "s1", message_id: "m1" } }), { status: 200 })
    }
    if (call.url.includes("/chat_sessions/s1/events")) return sse(events)
    throw new Error(`unexpected ${call.url}`)
  })
  try {
    const { loader } = await loaderFor(INTL_AUTH)
    const res = await loader.fetch(chatUrl(loader), {
      method: "POST",
      body: JSON.stringify({
        model: "gpt-5.2-intl",
        stream: true,
        messages: [
          { role: "system", content: "sys" },
          { role: "user", content: "hi" },
        ],
      }),
    })
    assert.equal(res.status, 200)

    const create = fake.calls[0]
    assert.equal(create.url, "https://core-normal.trae.ai/api/remote/v1/chat_sessions")
    const sent = JSON.parse(create.init.body)
    assert.equal(sent.mode, "code")
    assert.equal(sent.env, "remote")
    assert.equal(sent.origin, "web")
    assert.equal(sent.initial_message.model_selection_strategy, "manual")
    assert.equal(sent.initial_message.model_name, "gpt-5.2", "-intl 后缀发上游前剥掉")
    assert.equal(sent.initial_message.agent_type, "solo_agent_remote")
    const query = JSON.parse(sent.initial_message.query)
    assert.equal(query[0].type, "text")
    assert.equal(query[0].data.content, "[System]\nsys\n\nhi", "历史被展平成带角色前缀的文本")
    assert.ok(sent.initial_message.common_params)
    assert.equal(create.init.headers.origin, "https://work.trae.ai")

    const eventsCall = fake.calls[1]
    assert.match(eventsCall.url, /reply_to_message_id=m1$/)

    const text = await res.text()
    const pieces = [...text.matchAll(/"content":"([^"]*)"/g)].map((m) => m[1])
    assert.deepEqual(pieces, ["先", "想", "再答"], "累积 thought 只能吐新增片段（不能重复整段）")
    assert.match(text, /"prompt_tokens":5/)
    assert.match(text, /"finish_reason":"stop"/)
  } finally {
    fake.restore()
  }
})

test("trae: Intl 的 auto 走服务端挑模型（model_name 留空）", async () => {
  const fake = installFetch((call) => {
    if (call.url.endsWith("/chat_sessions")) {
      return new Response(JSON.stringify({ code: 0, data: { chat_session_id: "s9", message_id: "m9" } }), { status: 200 })
    }
    return sse('event:plan_item\ndata:{"id":"i","thought":"ok"}\n\nevent:done\ndata:{"finish_reason":"stop"}\n\n')
  })
  try {
    const { loader } = await loaderFor(INTL_AUTH)
    await loader.fetch(chatUrl(loader), {
      method: "POST",
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] }),
    })
    const sent = JSON.parse(fake.calls[0].init.body)
    assert.equal(sent.initial_message.model_selection_strategy, "auto")
    assert.equal(sent.initial_message.model_name, "")
  } finally {
    fake.restore()
  }
})