// Start Plan 通道：请求体官方变换 + 响应转换 + 资格判断（不出网）。
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-zai-sp-"))

import test from "node:test"
import assert from "node:assert/strict"

import {
  anthropicJsonToOpenAI,
  anthropicStreamToOpenAI,
  buildStartPlanBody,
  clearStartPlanCache,
  deviceFor,
  sessionFor,
  startPlanEligible,
  startPlanHeaders,
  _internals,
} from "../src/providers/zcode/startplan.mjs"

const AUTH = {
  access: "pt",
  refresh: "jwt-1",
  expires: 0,
  accountId: "uid-sp",
  metadata: { provider: "zai", plan: "coding-plan", uid: "uid-sp", jwt: "jwt-1" },
}

test("startplan: system 固定三块 + 官方 cliPrefix + context_prefix 首轮", () => {
  const body = buildStartPlanBody(
    { model: "glm-5.4", max_tokens: 64, messages: [{ role: "system", content: "你是测试助手" }, { role: "user", content: "hi" }] },
    { model: "glm-5.4", stream: false, provider: "zai", deviceMid: deviceFor(AUTH), sessionId: sessionFor(AUTH) },
  )
  assert.equal(body.model, "glm-5.4")
  assert.equal(body.stream, false)
  assert.equal(body.system.length, 3, "官方固定三块")
  assert.equal(body.system[0].text, _internals.PROMPT.cliPrefix)
  assert.match(body.system[1].text, /Desktop Context/)
  assert.ok(body.system[2].text.startsWith("\n\n"), "第三块必须带显式 \\n\\n 前缀")
  assert.match(body.system[2].text, /Environment/, "第三块是官方动态段")
  assert.match(body.system[2].text, /你是测试助手/, "调用方 system 折进第三块")
  assert.equal(body.system[2].text.split("你是测试助手").length - 1, 1, "不应出现第四块")
  for (const b of body.system) assert.deepEqual(b.cache_control, { type: "ephemeral" })
  // 首轮是 context_prefix（日期提醒），原 user 在第二位（system 已折进第三块）
  assert.equal(body.messages.length, 2)
  assert.match(body.messages[0].content[0].text, /^<system-reminder>Today's date is \d{4}-\d{2}-\d{2}\.<\/system-reminder>$/)
  assert.equal(body.messages[1].content[0].text, "hi")
  // 最后一条消息最后一个 block 带 cache_control
  const last = body.messages[body.messages.length - 1]
  assert.deepEqual(last.content[last.content.length - 1].cache_control, { type: "ephemeral" })
  // metadata.user_id 是 Z.ai 形状
  const mu = JSON.parse(body.metadata.user_id)
  assert.equal(mu.device_id, deviceFor(AUTH))
  assert.equal(mu.account_uuid, "")
  assert.equal(mu.session_id, sessionFor(AUTH))
  // glm-5.4 走 effort + thinking
  assert.equal(body.thinking.type, "enabled")
  assert.equal(body.output_config.effort, "max")
  assert.equal(body.max_tokens, 64 + 32000)
})

test("startplan: 工具与 tool_calls 翻译成 Anthropic tools / tool_use / tool_result", () => {
  const body = buildStartPlanBody(
    {
      model: "glm-5.4",
      messages: [
        { role: "user", content: "查一下天气" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"北京"}' } }],
        },
        { role: "tool", tool_call_id: "call_1", content: "晴 25度" },
      ],
      tools: [{ type: "function", function: { name: "get_weather", description: "查天气", parameters: { type: "object", properties: { city: { type: "string" } } } } }],
      tool_choice: "auto",
    },
    { model: "glm-5.4", stream: false, provider: "zai", deviceMid: "d", sessionId: "s" },
  )
  assert.equal(body.tools.length, 1)
  assert.equal(body.tools[0].name, "get_weather")
  assert.equal(body.tools[0].input_schema.type, "object")
  assert.deepEqual(body.tool_choice, { type: "auto" })
  const assistant = body.messages.find((m) => m.role === "assistant")
  assert.equal(assistant.content[0].type, "tool_use")
  assert.equal(assistant.content[0].id, "call_1")
  assert.deepEqual(assistant.content[0].input, { city: "北京" })
  const toolMsg = body.messages.find((m) => Array.isArray(m.content) && m.content[0]?.type === "tool_result")
  assert.equal(toolMsg.content[0].tool_use_id, "call_1")
  assert.equal(toolMsg.content[0].content, "晴 25度")
})

test("startplan: 非流式 Anthropic → OpenAI（文本/思考/工具/缓存用量）", () => {
  const out = anthropicJsonToOpenAI(
    {
      id: "msg_1",
      type: "message",
      role: "assistant",
      stop_reason: "end_turn",
      content: [
        { type: "thinking", thinking: "想一想" },
        { type: "text", text: "OK" },
      ],
      usage: { input_tokens: 100, output_tokens: 5, cache_read_input_tokens: 800, cache_creation_input_tokens: 20 },
    },
    "glm-5.4",
  )
  assert.equal(out.object, "chat.completion")
  assert.equal(out.choices[0].message.content, "OK")
  assert.equal(out.choices[0].message.reasoning_content, "想一想")
  assert.equal(out.choices[0].finish_reason, "stop")
  assert.equal(out.usage.prompt_tokens, 920)
  assert.equal(out.usage.completion_tokens, 5)
  assert.equal(out.usage.prompt_tokens_details.cached_tokens, 800)
  assert.equal(out.usage.prompt_tokens_details.cache_write_tokens, 20)
})

test("startplan: 流式 Anthropic SSE → OpenAI SSE（文本与结束帧带 usage）", async () => {
  const sse = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_s","model":"glm-5.4","usage":{"input_tokens":10,"cache_read_input_tokens":4}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"想"}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"OK"}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ].join("")
  const upstream = new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
  const res = anthropicStreamToOpenAI(upstream, "glm-5.4")
  assert.equal(res.status, 200)
  const text = await res.text()
  assert.match(text, /"role":"assistant"/)
  assert.match(text, /"reasoning_content":"想"/)
  assert.match(text, /"content":"OK"/)
  assert.match(text, /"finish_reason":"stop"/)
  assert.match(text, /"cached_tokens":4/)
  assert.match(text, /"prompt_tokens":14/)
  assert.match(text, /data: \[DONE\]/)
})

test("startplan: 下游取消流时会取消上游请求（防止 3008 in-flight 泄漏）", async () => {
  let upstreamCanceled = false
  const encoder = new TextEncoder()
  const upstream = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode('event: message_start\ndata: {"type":"message_start","message":{"id":"msg-c","model":"glm-5.4","usage":{"input_tokens":1}}}\n\n'),
        )
      },
      cancel() {
        upstreamCanceled = true
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  )
  const res = anthropicStreamToOpenAI(upstream, "glm-5.4")
  const reader = res.body.getReader()
  await reader.read()
  await reader.cancel("client gone")
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(upstreamCanceled, true, "下游 cancel 必须传导到上游 body")
})

test("startplan: 资格判断——生效且覆盖模型才走 Start Plan", async () => {
  clearStartPlanCache()
  const original = globalThis.fetch
  const now = Math.floor(Date.now() / 1000)
  let payload = {
    code: 0,
    data: {
      server_time: now,
      plans: [
        {
          plan_id: "zai-v3-start-plan-1218-e38c",
          name: "ZAI WEEKEND BUILD",
          status: "active",
          starts_at: now - 60,
          ends_at: now + 3600,
          entitlements: [{ show_name: "GLM-5.4", grant_units: 100000000, effective_at: now - 10, capabilities: ["model:glm-5.4"] }],
        },
      ],
      balances: [],
    },
  }
  globalThis.fetch = async () => new Response(JSON.stringify(payload), { status: 200 })
  try {
    assert.equal(await startPlanEligible(AUTH, "glm-5.4"), true)
    assert.equal(await startPlanEligible(AUTH, "glm-5.3-flash"), false, "未覆盖的模型不走")
    clearStartPlanCache()

    // 未生效 → false
    payload.data.plans[0].entitlements[0].effective_at = now + 600
    assert.equal(await startPlanEligible(AUTH, "glm-5.4"), false)
    clearStartPlanCache()

    // balances 已把该 plan 花光 → false
    payload.data.plans[0].entitlements[0].effective_at = now - 10
    payload.data.balances = [{ plan_id: "zai-v3-start-plan-1218-e38c", total_units: 100, remaining_units: 0 }]
    assert.equal(await startPlanEligible(AUTH, "glm-5.4"), false)
    clearStartPlanCache()

    // 余额读取失败 → undefined（不能缓存成 false，否则 60 秒内全掉到 coding 路径回 403）
    globalThis.fetch = async () => {
      throw Object.assign(new Error("EPROTO: TLS handshake failed"), { code: "EPROTO" })
    }
    assert.equal(await startPlanEligible(AUTH, "glm-5.4"), undefined)
    // 恢复后重新读到 true（未知只缓存 5 秒；这里清缓存立即验证）
    payload.data.balances = []
    globalThis.fetch = async () => new Response(JSON.stringify(payload), { status: 200 })
    clearStartPlanCache()
    assert.equal(await startPlanEligible(AUTH, "glm-5.4"), true)
  } finally {
    globalThis.fetch = original
    clearStartPlanCache()
  }
})

test("startplan: 请求头含 plan JWT、X-Device-Mid 与官方客户端身份", () => {
  const h = startPlanHeaders(AUTH, { sessionId: "sess-1", deviceMid: "dev-1", queryId: "q-1" })
  assert.equal(h.authorization, "Bearer jwt-1")
  assert.equal(h["X-Device-Mid"], "dev-1")
  assert.equal(h["X-Title"], "Z Code@electron")
  assert.equal(h["X-ZCode-Agent"], "glm")
  assert.equal(h["anthropic-version"], "2023-06-01")
  assert.equal(h["x-session-id"], "sess-1")
  assert.equal(h["x-query-id"], "q-1")
  assert.match(h["User-Agent"], / ai-sdk\/anthropic\/3\.0\.81$/)
  assert.equal(h["x-zcode-session-type"], "main")
  assert.equal(h["x-zcode-query-source"], "main_turn")
})