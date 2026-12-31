// trae：请求改写 + SOLO/Intl SSE 转换 + 谱系分流（假 fetch，不出网）。
// CN/SOLO 聊天自 2026-12-31 起走 /api/agent/v5/generate（密封体），见 v5.mjs。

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
import { unsealV5, V5_PATH, V5_CLIENT } from "../src/providers/trae/v5.mjs"

const CN_AUTH = {
  access: "AT1",
  refresh: "RT1",
  expires: Date.now() + 3600_000,
  metadata: { uid: "u-1", variant: "cn", domain: "trae.cn", deviceId: "123456789012345", machineId: "m1" },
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

// 解出一次 v5 请求的明文（测试里校验字段映射与密封）。
function bodyOf(call) {
  const h = call.init.headers
  return JSON.parse(unsealV5(String(call.init.body), h["x-request-pin"], h["x-requested-at"]))
}

// v5 线上事件（由 2026-12-31 实测抓流整理）→ 经 v5ToSolo 回写成 v3 SOLO 事件。
const V5_SSE = [
  "event:context_config",
  'data:{"context_id":"ctx_1","agent":{"function":"solo_work_lite"}}',
  "",
  "event:reasoning_delta",
  'data:{"delta":"先想一下"}',
  "",
  "event:output_text_delta",
  'data:{"delta":"你好"}',
  "",
  "event:tool_call_delta",
  'data:{"tool_call_id":"c1","tool_name":"read","arguments_delta":"{\\"p\\":1}"}',
  "",
  "event:token_usage",
  'data:{"prompt_tokens":21,"completion_tokens":142,"total_tokens":163,"reasoning_tokens":135}',
  "",
  "event:request_completion",
  'data:{"status":"completed","finish_reason":"stop"}',
  "",
].join("\n")

async function loaderFor(auth, input = {}) {
  const hooks = await traePlugin()(input)
  const loader = await hooks.auth.loader(async () => auth)
  return { loader, hooks }
}

const chatUrl = (loader) => `${loader.baseURL}/chat/completions`

// test the plugin option switch (agent_v5) below — how magpie exposes it:
const optionInput = (value) => ({ magpie: { option: (_provider, key) => (key === "agent_v5" ? value : undefined) } })

const LEGACY_SSE = [
  "event:output",
  'data:{"response":"旧通道"}',
  "",
  "event:done",
  'data:{"finish_reason":"stop"}',
  "",
].join("\n")

test("trae: CN 请求打到 v5/generate，头是 v5 客户端那一套（带密封头）", async () => {
  const fake = installFetch(() => sse(V5_SSE))
  try {
    const { loader } = await loaderFor(CN_AUTH)
    await loader.fetch(chatUrl(loader), {
      method: "POST",
      body: JSON.stringify({ model: "glm-5.2", stream: true, messages: [{ role: "user", content: "hi" }] }),
    })
    const call = fake.calls[0]
    assert.equal(call.url, `${CN.agentHost}${V5_PATH}`)
    assert.equal(call.url, "https://trae-api-cn.mchost.guru/api/agent/v5/generate")
    const h = call.init.headers
    assert.equal(h.authorization, "Cloud-IDE-JWT AT1")
    assert.equal(h["x-ide-token"], "AT1")
    assert.equal(h["x-app-id"], "6eefa01c-1036-4c7e-9ca5-d891f63bfcd8")
    assert.equal(h["x-ide-version"], V5_CLIENT.version)
    assert.equal(h["x-harness"], "1", "v5 入口检查必带 x-harness")
    assert.equal(h["x-device-id"], "123456789012345")
    assert.ok(/^[0-9a-f]{16}$/.test(h["x-request-pin"]), "x-request-pin 是 8 字节 salt 的 hex")
    assert.ok(/^\d+$/.test(h["x-requested-at"]), "x-requested-at 是 Unix 秒")
    // refresh token 绝不能出现在聊天请求里
    assert.equal(h["x-refresh-token"], undefined)
  } finally {
    fake.restore()
  }
})

test("trae: body 是 v5 形状 —— function=solo_work_lite，config_name/模型剥后缀，只留白名单字段", async () => {
  const fake = installFetch(() => sse(V5_SSE))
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
        reasoning_effort: "high",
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
    const sent = bodyOf(fake.calls[0])
    assert.equal(sent.run_context.agent.function, "solo_work_lite")
    assert.equal(sent.run_context.agent.config_name, "glm-5.2")
    assert.equal(sent.run_context.agent.model_name, "glm-5.2")
    assert.equal(sent.options.reasoning_effort_level, "high")
    const text = sent.input.user_message.messages[0].text_content
    assert.match(text, /be brief/, "developer→system 的内容进入展平后的 prompt 头部")
    assert.match(text, /用户: hi/)
    assert.match(text, /助手调用了工具：read\(\{\}\)/, "assistant 的 tool_calls 内联为可读记录")
    assert.match(text, /工具结果 c0/, "tool 结果内联")
    assert.doesNotMatch(JSON.stringify(sent), /stream_options|response_format|temperature/, "白名单外字段不下发")
  } finally {
    fake.restore()
  }
})

test("trae: v5 请求里 reasoning_effort 未指定/auto/none/off 不带 options（保持 v3 语义）", async () => {
  for (const effort of [undefined, "auto", "none", "off"]) {
    const fake = installFetch(() => sse(V5_SSE))
    try {
      const { loader } = await loaderFor(CN_AUTH)
      const req = { model: "glm-5.2", stream: true, messages: [{ role: "user", content: "hi" }] }
      if (effort !== undefined) req.reasoning_effort = effort
      await loader.fetch(chatUrl(loader), { method: "POST", body: JSON.stringify(req) })
      const sent = bodyOf(fake.calls[0])
      assert.equal(sent.options, undefined, `effort=${JSON.stringify(effort)} 不应带 options`)
      assert.equal(sent.options?.reasoning_effort_level, undefined)
    } finally {
      fake.restore()
    }
  }
  // 明确档位仍映射：low → light
  const fake = installFetch(() => sse(V5_SSE))
  try {
    const { loader } = await loaderFor(CN_AUTH)
    await loader.fetch(chatUrl(loader), {
      method: "POST",
      body: JSON.stringify({ model: "glm-5.2", stream: true, reasoning_effort: "low", messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(bodyOf(fake.calls[0]).options.reasoning_effort_level, "light")
  } finally {
    fake.restore()
  }
})

test("trae: v5 通道收到图片/音频 content → 400 unsupported_content，不静默丢弃、不出网", async () => {
  const fake = installFetch(() => {
    throw new Error("should not be called")
  })
  try {
    const { loader } = await loaderFor(CN_AUTH)
    const res = await loader.fetch(chatUrl(loader), {
      method: "POST",
      body: JSON.stringify({
        model: "glm-5.2",
        stream: true,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "看图" },
              { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
            ],
          },
        ],
      }),
    })
    assert.equal(res.status, 400)
    const body = await res.json()
    assert.equal(body.error.code, "unsupported_content")
    assert.match(body.error.message, /image_url/)
    assert.equal(fake.calls.length, 0, "拒绝发生在出网之前")
  } finally {
    fake.restore()
  }
})

test("trae: 工具 schema 进 capabilities.mcp_tools（input_schema 字符串），tool_choice 名称进提示词", async () => {
  const fake = installFetch(() => sse(V5_SSE))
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
    const sent = bodyOf(fake.calls[0])
    const caps = sent.run_context.capabilities
    assert.deepEqual(caps.available_tool_list, ["read"], "solo_work_lite 原生暴露声明工具（实测 allowed_tool_names 非空）")
    assert.deepEqual(caps.mcp_tool_names.client, ["read"])
    const schema = caps.mcp_tools[0].tools[0].input_schema
    assert.equal(typeof schema, "string", "v5 的 input_schema 是 JSON 字符串")
    assert.deepEqual(JSON.parse(schema), { type: "object", properties: { p: { type: "string" } } })
    assert.match(sent.input.user_message.messages[0].text_content, /本轮必须调用工具：read/)
  } finally {
    fake.restore()
  }
})

test("trae: 模型名里的 -solo 后缀发上游前剥掉", async () => {
  const fake = installFetch(() => sse(V5_SSE))
  try {
    const { loader } = await loaderFor(SOLO_AUTH)
    await loader.fetch(chatUrl(loader), {
      method: "POST",
      body: JSON.stringify({ model: "kimi-k3-solo", messages: [{ role: "user", content: "hi" }] }),
    })
    const sent = bodyOf(fake.calls[0])
    assert.equal(sent.run_context.agent.config_name, "kimi-k3")
    assert.equal(sent.run_context.agent.model_name, "kimi-k3")
  } finally {
    fake.restore()
  }
})

test("trae: v5 SSE → OpenAI SSE（正文/思考/工具调用/usage/finish 全部到位）", async () => {
  const fake = installFetch(() => sse(V5_SSE))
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
    assert.match(text, /"prompt_tokens":21/)
    assert.match(text, /"reasoning_tokens":135/)
    assert.match(text, /"finish_reason":"tool_calls"/, "有工具调用时 finish=tool_calls")
    assert.match(text, /data: \[DONE\]/)
    assert.doesNotMatch(text, /event: ?(metadata|context_config|output_text_delta)/, "v5 事件名不能出现在 OpenAI 流里")
  } finally {
    fake.restore()
  }
})

test("trae: 非流式请求聚合成 chat.completion（含 reasoning 与 tool_calls）", async () => {
  const fake = installFetch(() => sse(V5_SSE))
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
    assert.equal(body.choices[0].finish_reason, "tool_calls")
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
test("trae: agent_v5 开关关掉 → 走旧 llm_utils_chat 通道（v3 形状 + 旧头）", async () => {
  const fake = installFetch(() => sse(LEGACY_SSE))
  try {
    const { loader } = await loaderFor(CN_AUTH, optionInput(false))
    const res = await loader.fetch(chatUrl(loader), {
      method: "POST",
      body: JSON.stringify({
        model: "glm-5.2",
        stream: true,
        reasoning_effort: "high",
        temperature: 0.3,
        top_p: 0.9,
        max_tokens: 123,
        stop: ["END"],
        presence_penalty: 0.5,
        frequency_penalty: 0.25,
        seed: 7,
        n: 1,
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    assert.equal(res.status, 200)
    const call = fake.calls[0]
    assert.equal(call.url, "https://trae-api-cn.mchost.guru/api/agent/v3/llm_utils_chat", "开关关闭后走旧通道")
    const sent = JSON.parse(call.init.body)
    assert.equal(sent.function, "solo_work_lite")
    assert.equal(sent.config_name, "glm-5.2")
    assert.equal(sent.stream, true)
    assert.equal(sent.temperature, 0.3, "旧 v3 通道仍下发原有采样字段")
    assert.equal(sent.top_p, 0.9)
    assert.equal(sent.max_tokens, 123)
    assert.deepEqual(sent.stop, ["END"])
    assert.equal(sent.presence_penalty, 0.5)
    assert.equal(sent.frequency_penalty, 0.25)
    assert.equal(sent.seed, 7)
    assert.equal(sent.n, 1)
    assert.equal(sent.reasoning_effort, "high")
    assert.equal(call.init.headers["x-cloudide-token"], "AT1")
    const text = await res.text()
    assert.match(text, /"content":"旧通道"/)
  } finally {
    fake.restore()
  }
})

test("trae: agent_v5 开关开着/未声明（默认）→ 走 v5/generate", async () => {
  for (const input of [optionInput(true), {}]) {
    const fake = installFetch(() => sse(V5_SSE))
    try {
      const { loader } = await loaderFor(CN_AUTH, input)
      await loader.fetch(chatUrl(loader), {
        method: "POST",
        body: JSON.stringify({ model: "glm-5.2", stream: true, messages: [{ role: "user", content: "hi" }] }),
      })
      assert.equal(fake.calls[0].url, "https://trae-api-cn.mchost.guru/api/agent/v5/generate")
    } finally {
      fake.restore()
    }
  }
})
