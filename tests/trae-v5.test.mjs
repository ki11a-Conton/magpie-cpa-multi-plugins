// Trae v5 适配层单测（全假 fetch，不出网）：
//   · 密封/解密往返与 AAD 绑定
//   · 头集（x-harness / 版本常量 / 密封头）
//   · 请求体字段映射（flatten / capabilities / effort / tool_choice）
//   · v5 SSE → v3 SOLO 事件（正文/思考/usage/工具/断开/停滞/子代理过滤）
//   · 工具调用（solo_work_lite 原生 tool_call_delta → OpenAI tool_calls；分片参数合并）
//   · 取消（abort → /api/agent/v5/stop）、空对话、HTTP 错误直通
//
// 协议依据（2026-12-31 真实请求实测，见脚本 scripts/probe-v5*.mjs、.tmp/probe-v5-*.mjs）：
//   function=solo_work_lite 在 v5 原生暴露声明工具（allowed_tool_names 非空，
//   tool_call_delta 的 tool_name 就是客户端工具名），chat_v3 只支持纯文本。

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-trae-v5-"))

import test from "node:test"
import assert from "node:assert/strict"

import {
  sealV5,
  unsealV5,
  v5Headers,
  v5Host,
  buildV5Body,
  flattenTranscript,
  messageText,
  reasoningLevelOf,
  V5UnsupportedContentError,
  v5RoundEvents,
  v5Turn,
  v5ToSolo,
  v5Send,
  soloResponse,
  V5_PATH,
  V5_STOP_PATH,
  V5_CLIENT,
  V5_FUNCTION,
} from "../src/providers/trae/v5.mjs"

const AUTH = {
  access: "AT-v5",
  metadata: { uid: "u-v5", variant: "cn", deviceId: "123456789012345", machineId: "a".repeat(64) },
}
const DEVICE = { deviceId: "123456789012345", machineId: "a".repeat(64) }

function installFetch(handler) {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    const call = { url, init: init ?? {} }
    calls.push(call)
    return handler(call, calls.length)
  }
  return { calls, restore: () => { globalThis.fetch = original } }
}

const sse = (text) => new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } })
const ev = (name, obj) => `event:${name}\ndata:${JSON.stringify(obj)}\n\n`

async function collect(gen) {
  const out = []
  for await (const x of gen) out.push(x)
  return out
}

test("v5 seal: 密封→解密往返一致；base64 结构是 nonce(12)+ct+tag(16)", () => {
  const plain = JSON.stringify({ hello: "世界", n: 42 })
  const salt = Buffer.from("0011223344556677", "hex")
  const nonce = Buffer.alloc(12, 7)
  const at = 1798664126
  const sealed = sealV5(plain, { salt, nonce, at })
  assert.equal(sealed.pin, "0011223344556677")
  assert.equal(sealed.at, "1798664126")
  const raw = Buffer.from(sealed.body, "base64")
  assert.equal(raw.subarray(0, 12).toString("hex"), nonce.toString("hex"), "nonce 在头部")
  assert.ok(raw.length > 12 + 16, "至少含 16 字节 tag")
  assert.equal(unsealV5(sealed.body, sealed.pin, sealed.at), plain)
})

test("v5 seal: AAD（x-requested-at）被改就解不开——证明 AAD 绑定", () => {
  const sealed = sealV5("payload", { at: 1000 })
  assert.equal(unsealV5(sealed.body, sealed.pin, "1000"), "payload")
  assert.throws(() => unsealV5(sealed.body, sealed.pin, "1001"))
})

test("v5 seal: 每次密封的 salt/nonce 都不同（x-request-pin 不复用）", () => {
  const a = sealV5("x")
  const b = sealV5("x")
  assert.notEqual(a.pin, b.pin)
  assert.notEqual(a.body, b.body)
})

test("v5 headers: 带 x-harness:1、v5 版本常量、密封头与身份头", () => {
  const sealed = sealV5("{}")
  const h = v5Headers(AUTH, DEVICE, sealed)
  assert.equal(h["x-harness"], "1")
  assert.equal(h["x-ide-version"], V5_CLIENT.version)
  assert.equal(h["x-ide-version-code"], V5_CLIENT.code)
  assert.equal(h["x-app-version"], V5_CLIENT.version)
  assert.equal(h["x-app-version-code"], V5_CLIENT.code)
  assert.equal(h.authorization, "Cloud-IDE-JWT AT-v5")
  assert.equal(h["x-ide-token"], "AT-v5")
  assert.equal(h["x-device-id"], DEVICE.deviceId)
  assert.equal(h["x-machine-id"], DEVICE.machineId)
  assert.equal(h["x-request-pin"], sealed.pin)
  assert.equal(h["x-requested-at"], sealed.at)
  assert.equal(h["x-requested-at-ms"], sealed.atMs)
  assert.equal(h.referer, `${v5Host()}${V5_PATH}`)
  assert.match(h.traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
  // 不带 refresh token / 不带 v3 的私有头
  assert.equal(h["x-refresh-token"], undefined)
  assert.equal(h["x-cloudide-token"], undefined)
})

test("v5 body: function=solo_work_lite、模型进 model_name/config_name、effort 映射、turn 三元组", () => {
  const b = buildV5Body({
    model: "glm-5.2",
    messages: [{ role: "user", content: "hi" }],
    tools: [],
    effort: "xhigh",
  })
  assert.equal(V5_FUNCTION, "solo_work_lite", "与 v3 原路径的 functionFor 一致，且实测原生支持工具")
  assert.equal(b.run_context.agent.function, V5_FUNCTION)
  assert.equal(b.run_context.agent.agent_type, V5_FUNCTION)
  assert.equal(b.run_context.agent.model_name, "glm-5.2")
  assert.equal(b.run_context.agent.config_name, "glm-5.2")
  assert.equal(b.options.reasoning_effort_level, "extra_high")
  assert.deepEqual(b.history_id_list, [])
  assert.equal(b.input.user_message.messages[0].text_content, "用户: hi")
  assert.match(b.turn.user_message_id, /^[0-9a-f]{24}$/)
  assert.match(b.turn.conversation_id, /^[0-9a-f]{32}$/)
  assert.match(b.turn.agent_run_id, /^arun_[0-9a-f]{20}$/)
  assert.deepEqual(b.run_context.capabilities.available_tool_list, [])
  // effort 映射表（完整边界见下一个测试）
  assert.equal(reasoningLevelOf("low"), "light")
  assert.equal(reasoningLevelOf("minimal"), "light")
  assert.equal(reasoningLevelOf("high"), "high")
  assert.equal(reasoningLevelOf("max"), "extra_high")
  assert.equal(reasoningLevelOf("auto"), null, "auto 不发 reasoning_effort_level")
  assert.equal(reasoningLevelOf(undefined), null, "未指定时不强塞 high")
})

test("v5 effort: 未指定/auto/none/off/default 与未知值都不下发；v3 映射值照旧", () => {
  // v3 payload 语义：空 / auto / none / off 不发送 reasoning_effort；v5 沿用。
  for (const v of [undefined, null, "", "   ", "auto", "AUTO", "none", "off", "default", "turbo"]) {
    assert.equal(reasoningLevelOf(v), null, `effort=${JSON.stringify(v)} 应不下发`)
  }
  // 合法档位映射到 v5 的 light/high/extra_high
  assert.equal(reasoningLevelOf("minimal"), "light")
  assert.equal(reasoningLevelOf("low"), "light")
  assert.equal(reasoningLevelOf("light"), "light")
  assert.equal(reasoningLevelOf("medium"), "high")
  assert.equal(reasoningLevelOf("high"), "high")
  assert.equal(reasoningLevelOf("xhigh"), "extra_high")
  assert.equal(reasoningLevelOf("max"), "extra_high")
  assert.equal(reasoningLevelOf("extra_high"), "extra_high")
  assert.equal(reasoningLevelOf("extra-high"), "extra_high")
  assert.equal(reasoningLevelOf(" HIGH "), "high")
  // buildV5Body：未指定/auto/none/off 不产生 options.reasoning_effort_level
  for (const effort of [undefined, "", "auto", "none", "off"]) {
    const b = buildV5Body({ model: "m", messages: [{ role: "user", content: "hi" }], tools: [], effort })
    assert.equal(b.options, undefined, `effort=${JSON.stringify(effort)} 时不应带 options`)
  }
  const b = buildV5Body({ model: "m", messages: [{ role: "user", content: "hi" }], tools: [], effort: "max" })
  assert.deepEqual(b.options, { reasoning_effort_level: "extra_high" })
})

test("v5 content: 图片/音频/文件等 multimodal part 明确拒绝（不静默丢弃）", () => {
  const img = { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }
  const audio = { type: "input_audio", input_audio: { data: "AAAA", format: "wav" } }
  const file = { type: "file", file: { filename: "a.pdf", file_data: "data:application/pdf;base64,AAAA" } }
  assert.throws(
    () => messageText([{ type: "text", text: "看图" }, img]),
    (err) => err instanceof V5UnsupportedContentError && err.code === "unsupported_content" && err.kinds.includes("image_url"),
    "image_url 必须显式报错",
  )
  assert.throws(
    () => messageText([audio]),
    (err) => err instanceof V5UnsupportedContentError && err.kinds.includes("input_audio"),
    "input_audio 必须显式报错",
  )
  assert.throws(
    () => messageText([file]),
    (err) => err instanceof V5UnsupportedContentError && err.kinds.includes("file"),
    "file 必须显式报错",
  )
  assert.throws(
    () => messageText([{ type: "mystery", foo: 1 }]),
    (err) => err instanceof V5UnsupportedContentError && err.kinds.includes("mystery"),
    "未知 part 类型必须显式报错",
  )
  // 纯文本 part 行为不变（仍按换行拼接，空串忽略）
  assert.equal(messageText([{ type: "text", text: "a" }, { type: "text", text: "" }, { type: "text", text: "b" }]), "a\nb")
  // flattenTranscript / buildV5Body 同样拒绝，而不是把图片吞掉后照常发文本
  assert.throws(
    () => flattenTranscript([{ role: "user", content: [{ type: "text", text: "hi" }, img] }]),
    (err) => err instanceof V5UnsupportedContentError,
  )
  assert.throws(
    () => buildV5Body({ model: "m", messages: [{ role: "user", content: [{ type: "text", text: "hi" }, img] }], tools: [] }),
    (err) => err instanceof V5UnsupportedContentError && err.code === "unsupported_content",
  )
  // 仅图片、没有文本的请求也不能退化成 empty_prompt
  assert.throws(
    () => buildV5Body({ model: "m", messages: [{ role: "user", content: [img] }], tools: [] }),
    (err) => err instanceof V5UnsupportedContentError && err.kinds.includes("image_url"),
  )
})

test("v5Send: multimodal content → 400 unsupported_content（零出网，x-cpa-local）", async () => {
  const fake = installFetch(() => { throw new Error("should not be called") })
  try {
    const res = await v5Send(AUTH, {
      json: { messages: [{ role: "user", content: [{ type: "text", text: "看图" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] }] },
      model: "glm-5.2",
      device: DEVICE,
    })
    assert.equal(res.status, 400)
    assert.equal(res.headers.get("x-cpa-local"), "1")
    const body = await res.json()
    assert.equal(body.error.code, "unsupported_content")
    assert.match(body.error.message, /image_url/)
    assert.equal(fake.calls.length, 0, "拒绝必须发生在出网之前")
  } finally {
    fake.restore()
  }
})

test("v5 body: 空对话/全空白返回 null（v5Send 会给 400 empty_prompt）", () => {
  assert.equal(buildV5Body({ model: "m", messages: [], tools: [] }), null)
  assert.equal(buildV5Body({ model: "m", messages: [{ role: "user", content: "   " }], tools: [] }), null)
})

test("v5 flatten: system/developer 单独拎出；assistant tool_calls 与 tool 结果内联成可读记录", () => {
  const { system, prompt } = flattenTranscript([
    { role: "system", content: "sys prompt" },
    { role: "developer", content: "dev rule" },
    { role: "user", content: "查天气" },
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "c1", function: { name: "get_weather", arguments: '{"city":"北京"}' } }],
    },
    { role: "tool", tool_call_id: "c1", content: "晴 3℃" },
    { role: "assistant", content: "北京晴，3℃" },
    { role: "user", content: "谢谢你" },
  ])
  assert.equal(system, "sys prompt\n\ndev rule")
  assert.match(prompt, /用户: 查天气/)
  assert.match(prompt, /\[助手调用了工具：get_weather\(\{"city":"北京"\}\)\]/)
  assert.match(prompt, /\[工具结果 c1\]：晴 3℃/)
  assert.match(prompt, /助手: 北京晴，3℃/)
  assert.match(prompt, /用户: 谢谢你/)
  // v5 只收一条 text_message：system 与 prompt 拼在一起
  const b = buildV5Body({ model: "m", messages: [{ role: "system", content: "S" }, { role: "user", content: "U" }], tools: [] })
  assert.equal(b.input.user_message.messages[0].text_content, "S\n\n用户: U")
})

test("v5 body: tools → capabilities（available_tool_list=名字 / mcp_tool_names / mcp_tools 客户端 server）", () => {
  const tools = [
    { type: "function", function: { name: "get_weather", description: "weather", parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } } },
  ]
  const b = buildV5Body({ model: "m", messages: [{ role: "user", content: "hi" }], tools })
  const cap = b.run_context.capabilities
  // 实测：solo_work_lite 用这组字段原生暴露工具；缺 mcp_tool_names 时 allowed_tool_names 为空
  assert.deepEqual(cap.available_tool_list, ["get_weather"])
  assert.deepEqual(cap.mcp_tool_names, { client: ["get_weather"] })
  const server = cap.mcp_tools[0]
  assert.equal(server.server_name, "client")
  assert.equal(server.defer_loading_server_name, "client")
  assert.equal(server.tools[0].name, "get_weather")
  assert.equal(typeof server.tools[0].input_schema, "string")
  assert.equal(b.input.user_message.messages[0].text_content.includes("ToolSearch"), false, "不再写两段式规则（v5 原生工具调用）")
  // tool_choice 强制某个工具名时写进提示词
  const forced = buildV5Body({ model: "m", messages: [{ role: "user", content: "hi" }], tools, toolChoice: "get_weather" })
  assert.match(forced.input.user_message.messages[0].text_content, /【本轮必须调用工具：get_weather】/)
  const req = buildV5Body({ model: "m", messages: [{ role: "user", content: "hi" }], tools, toolChoice: "required" })
  assert.match(req.input.user_message.messages[0].text_content, /【本轮必须调用一个已声明的工具】/)
  // 无工具时不带 capabilities 的旧内容
  const noTools = buildV5Body({ model: "m", messages: [{ role: "user", content: "hi" }], tools: [] })
  assert.deepEqual(noTools.run_context.capabilities, { available_tool_list: [], mcp_tool_names: {}, mcp_tools: [] })
})

test("v5RoundEvents: 增量→v3 事件；reasoning/正文/usage 逐条产出；request_completion 收尾", async () => {
  const body = [
    ev("context_config", { context_id: "ctx_1" }),
    ev("reasoning_delta", { delta: "先" }),
    ev("reasoning_delta", { delta: "想" }),
    ev("output_text_delta", { delta: "你" }),
    ev("output_text_delta", { delta: "好" }),
    ev("token_usage", { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14, reasoning_tokens: 2 }),
    ev("history", { history: { history_id: "h1" } }),
    ev("request_completion", { status: "completed", finish_reason: "stop" }),
  ].join("")
  const ctx = { contextId: "", historyIds: [] }
  const state = {}
  const events = await collect(v5RoundEvents(sse(body).body, { modelLabel: "glm-5.2", stallMs: 0, ctx, state }))
  assert.deepEqual(events.map((e) => e.event), ["output", "output", "output", "output", "token_usage"])
  assert.deepEqual(events.filter((e) => e.event === "output").map((e) => JSON.parse(e.data)), [
    { reasoning_content: "先" },
    { reasoning_content: "想" },
    { response: "你" },
    { response: "好" },
  ])
  assert.deepEqual(JSON.parse(events.at(-1).data), { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14, reasoning_tokens: 2 })
  assert.deepEqual(state.outcome, { type: "text", finish: "stop" })
  assert.equal(ctx.contextId, "ctx_1")
  assert.deepEqual(ctx.historyIds, ["h1"])
})

test("v5RoundEvents: 工具调用（原生 tool_call_delta，分片参数合并）→ outcome.type=calls", async () => {
  const body = [
    ev("context_config", { context_id: "ctx_t" }),
    ev("tool_call_delta", { index: 0, tool_call_id: "call_1", tool_name: "get_weather", arguments_delta: '{"city":', execution_target: "harness" }),
    ev("tool_call_delta", { index: 0, tool_call_id: "call_1", tool_name: "get_weather", arguments_delta: '"北京"}', execution_target: "harness" }),
    ev("request_completion", { status: "completed", finish_reason: "tool_calls" }),
  ].join("")
  const ctx = { contextId: "", historyIds: [] }
  const state = {}
  const events = await collect(v5RoundEvents(sse(body).body, { modelLabel: "m", stallMs: 0, ctx, state }))
  assert.deepEqual(events, [], "工具调用回合不产正文事件")
  assert.equal(state.outcome.type, "calls")
  assert.equal(state.outcome.calls[0].name, "get_weather")
  assert.equal(state.outcome.calls[0].id, "call_1")
  assert.deepEqual(JSON.parse(state.outcome.calls[0].args), { city: "北京" })
})

test("v5RoundEvents: 子代理事件（parent_agent_run_id）被过滤；无 request_completion 判断开", async () => {
  const sub = ev("output_text_delta", { delta: "SUB", parent_agent_run_id: "arun_parent" })
  const ctx = { contextId: "", historyIds: [] }
  const state = {}
  const body = sub + ev("context_config", { context_id: "ctx_x" }) + ev("output_text_delta", { delta: "OK" })
  const events = await collect(v5RoundEvents(sse(body).body, { modelLabel: "m", stallMs: 0, ctx, state }))
  assert.deepEqual(events.filter((e) => e.event === "output").map((e) => JSON.parse(e.data)), [{ response: "OK" }], "子代理的增量不能混进客户端正文")
  assert.equal(state.outcome.type, "error")
  assert.match(state.outcome.message, /回合结束前断开/)
  assert.ok(events.some((e) => e.event === "error"), "断流要吐 event:error")
})

test("v5RoundEvents: 流内 error 事件 → outcome 是 error（带 code），并吐 event:error", async () => {
  const ctx = { contextId: "", historyIds: [] }
  const state = {}
  const events = await collect(v5RoundEvents(sse(ev("error", { code: 4011, message: "exceeded the rate limit" })).body, { modelLabel: "m", stallMs: 0, ctx, state }))
  assert.equal(state.outcome.type, "error")
  assert.equal(state.outcome.code, 4011)
  assert.equal(events[0].event, "error")
  assert.equal(JSON.parse(events[0].data).code, 4011)
})

test("v5RoundEvents: 停滞（流不再推进）→ V5_STALL error 事件", async () => {
  const ctx = { contextId: "", historyIds: [] }
  const state = {}
  const hang = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode(ev("output_text_delta", { delta: "x" })))
    },
  })
  const events = await collect(v5RoundEvents(hang, { modelLabel: "m", stallMs: 30, ctx, state }))
  assert.ok(events.some((e) => e.event === "error" && JSON.parse(e.data).code === "V5_STALL"))
  assert.equal(state.outcome?.type, "error")
  assert.equal(state.outcome.code, "V5_STALL")
})

test("v5Turn: 工具调用回合 → 吐 OpenAI tool_calls + done finish_reason=tool_calls（原生名字，不包 DeferExecuteTool）", async () => {
  const bodyObj = buildV5Body({
    model: "m",
    messages: [{ role: "user", content: "查天气" }],
    tools: [{ type: "function", function: { name: "get_weather", parameters: { type: "object", properties: { city: { type: "string" } } } } }],
  })
  const round = [
    ev("context_config", { context_id: "ctx_a" }),
    ev("tool_call_delta", { index: 0, tool_call_id: "call_9", tool_name: "get_weather", arguments_delta: '{"city":"北京"}', execution_target: "harness" }),
    ev("request_completion", { status: "completed", finish_reason: "tool_calls" }),
  ].join("")
  const events = await collect(v5Turn(sse(round), { modelLabel: "m", stallMs: 0 }))
  const out = events.find((e) => e.event === "output" && JSON.parse(e.data).tool_calls)
  assert.ok(out, "应有 tool_calls 输出")
  const tcs = JSON.parse(out.data).tool_calls
  assert.equal(tcs.length, 1)
  assert.equal(tcs[0].id, "call_9")
  assert.equal(tcs[0].function_call.name, "get_weather")
  assert.deepEqual(JSON.parse(tcs[0].function_call.arguments), { city: "北京" })
  assert.equal(events.at(-1).event, "done")
  assert.equal(JSON.parse(events.at(-1).data).finish_reason, "tool_calls")
})

test("v5Turn: tool_calls 回合但没有可用调用 → 明确报错（不静默空回答）", async () => {
  const bodyObj = buildV5Body({ model: "m", messages: [{ role: "user", content: "x" }], tools: [{ type: "function", function: { name: "get_weather", parameters: { type: "object", properties: {} } } }] })
  const round = [ev("context_config", { context_id: "ctx_b" }), ev("request_completion", { status: "completed", finish_reason: "tool_calls" })].join("")
  const events = await collect(v5Turn(sse(round), { modelLabel: "m", stallMs: 0 }))
  assert.equal(events.at(-1).event, "error")
  assert.match(JSON.parse(events.at(-1).data).message, /没有可用的工具调用/)
})

test("v5Turn: 文本回合直接收尾 done=stop", async () => {
  const bodyObj = buildV5Body({ model: "m", messages: [{ role: "user", content: "hi" }], tools: [] })
  const round = [ev("output_text_delta", { delta: "回" }), ev("request_completion", { status: "completed", finish_reason: "stop" })].join("")
  const events = await collect(v5Turn(sse(round), { modelLabel: "m", stallMs: 0 }))
  assert.deepEqual(events.map((e) => e.event), ["output", "done"])
  assert.equal(JSON.parse(events.at(-1).data).finish_reason, "stop")
})

test("v5Send: 200 的响应转成 v3 SOLO SSE（event:output/done），401/400 原样透传给 loader", async () => {
  const ok = [ev("context_config", { context_id: "ctx_e" }), ev("output_text_delta", { delta: "回" }), ev("request_completion", { status: "completed", finish_reason: "stop" })].join("")
  const fake = installFetch(() => sse(ok))
  try {
    const res = await v5Send(AUTH, { json: { messages: [{ role: "user", content: "hi" }] }, model: "glm-5.2", device: DEVICE })
    assert.equal(res.status, 200)
    const text = await res.text()
    assert.match(text, /event:output\ndata:\{"response":"回"\}/)
    assert.match(text, /event:done\ndata:\{"finish_reason":"stop"\}/)
  } finally {
    fake.restore()
  }

  const fake401 = installFetch(() => new Response('{"code":1001,"message":"auth"}', { status: 401 }))
  try {
    const res = await v5Send(AUTH, { json: { messages: [{ role: "user", content: "hi" }] }, model: "glm-5.2", device: DEVICE })
    assert.equal(res.status, 401, ">=400 的原始响应直接返回（loader 统一映射）")
  } finally {
    fake401.restore()
  }
})

test("v5Send: 空对话 → 400 empty_prompt，零出网", async () => {
  const fake = installFetch(() => { throw new Error("should not be called") })
  try {
    const res = await v5Send(AUTH, { json: { messages: [] }, model: "glm-5.2", device: DEVICE })
    assert.equal(res.status, 400)
    assert.equal((await res.json()).error.code, "empty_prompt")
    assert.equal(fake.calls.length, 0)
  } finally {
    fake.restore()
  }
})

test("v5Send: abort 信号中断流 → 调 /api/agent/v5/stop（带 context_id + action:cancel）", async () => {
  let controllerStart
  const hanging = new ReadableStream({
    start(c) {
      controllerStart = c
      c.enqueue(new TextEncoder().encode(ev("context_config", { context_id: "ctx_stop" })))
    },
  })
  const ac = new AbortController()
  const fake = installFetch((call) => {
    if (call.url.endsWith(V5_STOP_PATH)) return new Response('{"code":0,"message":"success"}', { status: 200 })
    return new Response(hanging, { status: 200, headers: { "content-type": "text/event-stream" } })
  })
  try {
    const res = await v5Send(AUTH, { json: { messages: [{ role: "user", content: "hi" }] }, model: "glm-5.2", device: DEVICE, signal: ac.signal })
    // 启动读取（触发第一次 pull，让 context_config 被处理），不 await 它——
    // 流里还没有任何可产出的 v3 事件，read 会一直挂到 abort 之后。
    const reader = res.body.getReader()
    const pendingRead = reader.read().catch(() => null)
    await new Promise((r) => setTimeout(r, 30))
    ac.abort()
    await new Promise((r) => setTimeout(r, 30))
    const stopCall = fake.calls.find((c) => c.url.endsWith(V5_STOP_PATH))
    assert.ok(stopCall, "abort 后必须调用 v5/stop")
    const h = stopCall.init.headers
    const sent = JSON.parse(unsealV5(String(stopCall.init.body), h["x-request-pin"], h["x-requested-at"]))
    assert.equal(sent.context_id, "ctx_stop")
    assert.equal(sent.action, "cancel")
    // 关闭流，收尾未决的 read
    try { controllerStart.close() } catch {}
    await pendingRead
    try { await reader.cancel() } catch {}
  } finally {
    fake.restore()
  }
})

test("v5Send: abort 早于 context_config → 继续等 context_config 再调 v5/stop（不遗留服务端任务）", async () => {
  let controllerStart
  const hanging = new ReadableStream({
    start(c) {
      controllerStart = c
    },
  })
  const ac = new AbortController()
  const fake = installFetch((call) => {
    if (call.url.endsWith(V5_STOP_PATH)) return new Response('{"code":0,"message":"success"}', { status: 200 })
    return new Response(hanging, { status: 200, headers: { "content-type": "text/event-stream" } })
  })
  try {
    const res = await v5Send(AUTH, { json: { messages: [{ role: "user", content: "hi" }] }, model: "glm-5.2", device: DEVICE, signal: ac.signal })
    const reader = res.body.getReader()
    const pendingRead = reader.read().catch(() => null)
    await new Promise((r) => setTimeout(r, 20))
    ac.abort() // context_config 尚未到达
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(fake.calls.some((c) => c.url.endsWith(V5_STOP_PATH)), false, "还不知道 context_id 时不能乱发 stop")
    // 服务端随后送来 context_config：必须补发 stop 取消服务端生成
    controllerStart.enqueue(new TextEncoder().encode(ev("context_config", { context_id: "ctx_late" })))
    await new Promise((r) => setTimeout(r, 50))
    const stopCall = fake.calls.find((c) => c.url.endsWith(V5_STOP_PATH))
    assert.ok(stopCall, "abort 后拿到 context_config 必须补发 v5/stop")
    const h = stopCall.init.headers
    const sent = JSON.parse(unsealV5(String(stopCall.init.body), h["x-request-pin"], h["x-requested-at"]))
    assert.equal(sent.context_id, "ctx_late")
    assert.equal(sent.action, "cancel")
    try { controllerStart.close() } catch {}
    await pendingRead
    try { await reader.cancel() } catch {}
  } finally {
    fake.restore()
  }
})

test("v5Send: abort 早于 context_config 且流始终没有 context_id → 不误发 stop，并断开上游", async () => {
  let controllerStart
  const hanging = new ReadableStream({
    start(c) {
      controllerStart = c
    },
  })
  const ac = new AbortController()
  let upstreamAborted = false
  const fake = installFetch((call) => {
    if (call.url.endsWith(V5_STOP_PATH)) return new Response("{}", { status: 200 })
    call.init.signal?.addEventListener("abort", () => {
      upstreamAborted = true
    })
    return new Response(hanging, { status: 200, headers: { "content-type": "text/event-stream" } })
  })
  try {
    const res = await v5Send(AUTH, { json: { messages: [{ role: "user", content: "hi" }] }, model: "glm-5.2", device: DEVICE, signal: ac.signal })
    const reader = res.body.getReader()
    const pendingRead = reader.read().catch(() => null)
    await new Promise((r) => setTimeout(r, 20))
    ac.abort()
    await new Promise((r) => setTimeout(r, 20))
    try { controllerStart.close() } catch {}
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(fake.calls.some((c) => c.url.endsWith(V5_STOP_PATH)), false, "没有 context_id 不能发 stop")
    assert.equal(upstreamAborted, true, "流结束后要断开上游请求，不能一直挂着")
    await pendingRead
    try { await reader.cancel() } catch {}
  } finally {
    fake.restore()
  }
})

test("soloResponse: 生成器抛错时冲出一条 event:error 再关流（不悬挂）", async () => {
  async function* boom() {
    yield { event: "output", data: JSON.stringify({ response: "半" }) }
    throw new Error("caput")
  }
  const res = soloResponse(boom())
  const text = await res.text()
  assert.match(text, /event:output/)
  assert.match(text, /event:error\ndata:\{"code":0,"message":"caput"\}/)
})

test("v5ToSolo: 单流生成器视图：reasoning/正文/tool/usage/done", async () => {
  const body = [
    ev("context_config", { context_id: "ctx_f" }),
    ev("reasoning_delta", { delta: "想" }),
    ev("output_text_delta", { delta: "答" }),
    ev("tool_call_delta", { tool_call_id: "t1", tool_name: "read", arguments_delta: '{"p":2}' }),
    ev("token_usage", { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 }),
    ev("request_completion", { status: "completed", finish_reason: "stop" }),
  ].join("")
  const events = await collect(v5ToSolo(sse(body).body, { modelLabel: "m" }))
  const kinds = events.map((e) => e.event)
  assert.deepEqual(kinds, ["output", "output", "token_usage", "output", "done"])
  assert.deepEqual(JSON.parse(events[0].data), { reasoning_content: "想" })
  assert.deepEqual(JSON.parse(events[1].data), { response: "答" })
  const tcs = JSON.parse(events[3].data).tool_calls
  assert.equal(tcs[0].function_call.name, "read")
  assert.equal(JSON.parse(events[4].data).finish_reason, "tool_calls")
})
