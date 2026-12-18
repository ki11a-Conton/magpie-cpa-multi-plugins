// Qoder 请求路径：请求体编解码 + 签名头 + SSE 信封解包 + 错误分流。
//
// 全程假 fetch，不出网。「不出网」是硬要求：真机探针要账号，测试不该依赖它。

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// ⚠ 测试**不许**碰真实的 ~/.cache/magpie：core 的 cacheRoot() 读这个变量，
//   而多个测试文件在无参 `node --test` 下是并发跑的 —— 共用一份模型快照会互相踩，
//   表现成「别人的测试随机失败」。每个文件一个独立临时目录，进程退出就不管了。
process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-qoder-request-"))

import test from "node:test"
import assert from "node:assert/strict"

import { buildQoderBody, cpaToUpstreamKey } from "../src/providers/qoder/body.mjs"
import { loaderHook, unwrapFrame, aggregateFrames } from "../src/providers/qoder/loader.mjs"
import { qoderDecode } from "../src/providers/qoder/protocol.mjs"

/** 假 fetch：记录调用，按 handler 返回。 */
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

const AUTH = {
  access: "dt-test",
  refresh: "drt-test",
  expires: Date.now() + 3_600_000,
  metadata: { region: "cn", uid: "u-1", nickname: "阿伟", userType: "personal_standard" },
}

/** 从 init.body（可能是 Uint8Array）读文本。 */
function initText(init) {
  const body = init?.body
  if (typeof body === "string") return body
  if (body instanceof Uint8Array) return Buffer.from(body).toString("utf8")
  return String(body ?? "")
}

function sseResponseOf(text) {
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } })
}

/** 上游信封：真 chunk 包在 {statusCodeValue, body} 里。 */
function envelope(inner) {
  return `data: ${JSON.stringify({ statusCodeValue: 200, body: inner })}\n\n`
}

// ── 请求体 ───────────────────────────────────────────────────────────────────

test("qoder body: 人类别名映射到上游键，未知名原样透传", () => {
  assert.equal(cpaToUpstreamKey("qwen3.8-max"), "qmodel_38max")
  assert.equal(cpaToUpstreamKey("glm-5.3"), "gmodel")
  assert.equal(cpaToUpstreamKey("kimi-k3"), "kmodel_latest")
  assert.equal(cpaToUpstreamKey("dmodel"), "dmodel")
  assert.equal(cpaToUpstreamKey("something-new"), "something-new")
  assert.equal(cpaToUpstreamKey(""), "auto")
})

test("qoder body: 图像输入直接拒绝（上游 body 没有图像字段，静默丢图更糟）", () => {
  assert.throws(
    () =>
      buildQoderBody(
        {
          model: "qmodel",
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "这是什么" },
                { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
              ],
            },
          ],
        },
        "qmodel",
        "personal_standard",
      ),
    /不支持图像输入/,
  )
})

test("qoder body: 没有 user 消息也要拒绝（上游需要 chat_context.text）", () => {
  assert.throws(
    () => buildQoderBody({ model: "qmodel", messages: [{ role: "system", content: "x" }] }, "qmodel", "u"),
    /没有 user 消息/,
  )
})

test("qoder body: developer 角色改成 system，其余成员原样保留", () => {
  const body = JSON.parse(
    buildQoderBody(
      {
        model: "qmodel",
        messages: [
          { role: "developer", content: "be nice" },
          { role: "user", content: "hi", extra_field: 42 },
        ],
      },
      "qmodel",
      "personal_standard",
    ),
  )
  assert.equal(body.messages[0].role, "system")
  assert.equal(body.messages[1].extra_field, 42, "客户端字段必须原样带上")
  assert.equal(body.chat_context.text.text, "hi")
  assert.equal(body.chat_context.extra.originalContent.text, "hi")
})

test("qoder body: content 为空但带 tool_calls 的 assistant 轮补上占位正文", () => {
  const body = JSON.parse(
    buildQoderBody(
      {
        model: "qmodel",
        messages: [
          { role: "user", content: "run it" },
          { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }] },
          { role: "tool", tool_call_id: "c1", content: "ok" },
        ],
      },
      "qmodel",
      "personal_standard",
    ),
  )
  assert.equal(body.messages[1].content, "Calling tools.")
})

test("qoder body: 模板 system prompt 不住里加（slim），model_config 用上游键且 source=system", () => {
  const body = JSON.parse(
    buildQoderBody(
      { model: "qmodel_38max", messages: [{ role: "user", content: "hi" }], tools: [{ type: "function", function: { name: "f" } }] },
      "qmodel_38max",
      "personal_standard",
    ),
  )
  assert.equal(body.stream, true, "上游只支持流式")
  assert.equal(body.model_config.key, "qmodel_38max")
  assert.equal(body.model_config.is_reasoning, true)
  assert.equal(body.model_config.source, "system")
  assert.equal(body.chat_context.extra.modelConfig.key, "qmodel_38max")
  assert.equal(body.messages.length, 1, "不允许把模板 system prompt 塞进来")
  assert.equal(body.tools.length, 1, "客户端 tools 要转发")
  assert.equal(body.agent_id, "agent_common")
  assert.equal(body.parameters.max_tokens, 32768)
})

test("qoder body: reasoning_effort 白名单注入，非法值不注入", () => {
  const on = JSON.parse(
    buildQoderBody({ model: "m", messages: [{ role: "user", content: "hi" }], reasoning_effort: "MAX" }, "m", "u"),
  )
  assert.equal(on.parameters.reasoning_effort, "max")
  assert.equal(on.parameters.enable_thinking, true)

  const off = JSON.parse(
    buildQoderBody({ model: "m", messages: [{ role: "user", content: "hi" }], reasoning_effort: "turbo" }, "m", "u"),
  )
  assert.equal(off.parameters.reasoning_effort, undefined)
})

test("qoder body: business.name 按码点截断 30，不切坏中文", () => {
  const long = "一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十多出来的"
  const body = JSON.parse(buildQoderBody({ model: "m", messages: [{ role: "user", content: long }] }, "m", "u"))
  assert.equal([...body.business.name].length, 30)
  assert.ok(!body.business.name.includes("\uFFFD"), "不能出现替换字符")
})

// ── SSE 信封 ─────────────────────────────────────────────────────────────────

test("qoder sse: 解包 {statusCodeValue, body}，跳过元数据行", () => {
  assert.deepEqual(unwrapFrame({ data: '{"statusCodeValue":200,"body":"{\\"x\\":1}"}' }), {
    kind: "skip",
    // x 既没有 choices 也没有 usage → 元数据，丢掉
  })
  const chunk = unwrapFrame({ data: JSON.stringify({ statusCodeValue: 200, body: JSON.stringify({ choices: [{ delta: { content: "hi" } }] }) }) })
  assert.equal(chunk.kind, "payload")
  assert.deepEqual(JSON.parse(chunk.data).choices[0].delta, { content: "hi" })
})

test("qoder sse: body 是对象形状的字符串也能解（两层 JSON）", () => {
  const inner = JSON.stringify({ choices: [{ delta: { content: "x" } }] })
  const frame = { data: JSON.stringify({ statusCodeValue: 200, body: inner }) }
  assert.equal(unwrapFrame(frame).kind, "payload")
})

test("qoder sse: [DONE] 与空 data 各归各类", () => {
  assert.equal(unwrapFrame({ data: "[DONE]" }).kind, "done")
  assert.equal(unwrapFrame({ data: JSON.stringify({ statusCodeValue: 200, body: "[DONE]" }) }).kind, "done")
  assert.equal(unwrapFrame({ data: "" }).kind, "skip")
})

test("qoder sse: 200 信封里带 error → error（不能被当成一次成功的空回复）", () => {
  const out = unwrapFrame({
    data: JSON.stringify({ statusCodeValue: 200, body: JSON.stringify({ error: { message: "model not found" } }) }),
  })
  assert.equal(out.kind, "error")
  assert.match(out.message, /model not found/)
})

test("qoder sse: statusCodeValue>=400 也是 error，并带上原始状态", () => {
  const out = unwrapFrame({ data: JSON.stringify({ statusCodeValue: 429, body: JSON.stringify({ error: "busy" }) }) })
  assert.equal(out.kind, "error")
  assert.match(out.message, /429/)
})

test("qoder aggregate: 非流式把 delta 拼成 message，含 tool_calls 与 usage", () => {
  const frames = [
    JSON.stringify({ id: "c1", created: 5, choices: [{ delta: { content: "你" } }] }),
    JSON.stringify({ id: "c1", created: 5, choices: [{ delta: { content: "好" } }] }),
    JSON.stringify({
      id: "c1",
      created: 5,
      choices: [{ delta: { tool_calls: [{ index: 0, id: "t1", function: { name: "f", arguments: '{"a"' } }] } }],
    }),
    JSON.stringify({ id: "c1", created: 5, choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ":1}" } }] }, finish_reason: "tool_calls" }] }),
    JSON.stringify({ id: "c1", created: 5, choices: [], usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 } }),
  ]
  const { completion } = aggregateFrames(frames, "qmodel")
  assert.equal(completion.choices[0].message.content, "你好")
  assert.equal(completion.choices[0].message.tool_calls[0].function.arguments, '{"a":1}')
  assert.equal(completion.choices[0].finish_reason, "tool_calls")
  assert.equal(completion.usage.total_tokens, 7)
  assert.equal(completion.model, "qmodel")
})

// ── loader ───────────────────────────────────────────────────────────────────

test("qoder loader: 未登录返回 {}（宿主据此不列模型）", async () => {
  const loader = await loaderHook()(async () => ({}))
  assert.deepEqual(loader, {})
})

test("qoder loader: 补全请求换了 URL、签了名、body 是 QoderEncoding", async () => {
  const stub = stubFetch(
    () => sseResponseOf(envelope(JSON.stringify({ choices: [{ delta: { content: "hi" } }] })) + "data: [DONE]\n\n"),
  )
  try {
    const loader = await loaderHook()(async () => AUTH)
    assert.equal(loader.baseURL, "https://gateway.qoder.com.cn/algo/api/v2/service/pro/sse")
    const res = await loader.fetch(`${loader.baseURL}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "qwen3.8-max", stream: true, messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(res.status, 200)

    const call = stub.calls[0]
    assert.match(call.url, /agent_chat_generation\?FetchKeys=llm_model_result/)
    const headers = call.init.headers
    assert.ok(String(headers.authorization).startsWith("Bearer COSY."), "必须带 COSY 信封")
    assert.equal(headers["x-model-key"], "qmodel_38max", "别名要映射成上游键")
    assert.equal(headers["cosy-user"], "u-1")
    assert.equal(headers.accept, "text/event-stream")

    // body 必须是 wire 形态，且解出来仍是合法的上游请求体
    const plain = qoderDecode(initText(call.init))
    const body = JSON.parse(plain)
    assert.equal(body.model_config.key, "qmodel_38max")
    assert.equal(body.stream, true)
  } finally {
    stub.restore()
  }
})

test("qoder loader: 非补全请求原样放行（如 /models）", async () => {
  const stub = stubFetch(() => new Response("{}", { status: 200 }))
  try {
    const loader = await loaderHook()(async () => AUTH)
    await loader.fetch("https://example.invalid/v1/models", { method: "GET" })
    assert.equal(stub.calls[0].url, "https://example.invalid/v1/models")
    assert.equal(stub.calls[0].init.method, "GET")
  } finally {
    stub.restore()
  }
})

test("qoder loader: 上游 401 → 抛 signInExpired（只标记这个账号）", async () => {
  const stub = stubFetch(() => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }))
  try {
    const loader = await loaderHook()(async () => AUTH)
    await assert.rejects(
      loader.fetch(`${loader.baseURL}/chat/completions`, {
        method: "POST",
        body: JSON.stringify({ model: "m", stream: true, messages: [{ role: "user", content: "hi" }] }),
      }),
      (err) => err.signIn === "expired",
    )
  } finally {
    stub.restore()
  }
})

test("qoder loader: 上游 403 → 403 模型级（不许变成 401 打死账号）", async () => {
  const stub = stubFetch(() => new Response(JSON.stringify({ error: "invalid model" }), { status: 403 }))
  try {
    const loader = await loaderHook()(async () => AUTH)
    const res = await loader.fetch(`${loader.baseURL}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "m", stream: true, messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(res.status, 403)
    const body = await res.json()
    assert.equal(body.error.type, "model_error")
  } finally {
    stub.restore()
  }
})

test("qoder loader: 上游 500 重试一次后给 503，并把原始码放进 X-Upstream-Status", async () => {
  const stub = stubFetch(() => new Response("boom", { status: 500 }))
  try {
    const loader = await loaderHook()(async () => AUTH)
    const res = await loader.fetch(`${loader.baseURL}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "m", stream: true, messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(stub.calls.length, 2, "5xx 必须在本地重试一次")
    assert.equal(res.status, 503)
    assert.equal(res.headers.get("x-upstream-status"), "500")
  } finally {
    stub.restore()
  }
})

test("qoder loader: 流式回包解包成 OpenAI SSE 并以 [DONE] 结束", async () => {
  const text =
    envelope(JSON.stringify({ choices: [{ index: 0, delta: { content: "你" } }] })) +
    envelope(JSON.stringify({ choices: [{ index: 0, delta: { content: "好" } }] })) +
    `data: ${JSON.stringify({ statusCodeValue: 200, body: JSON.stringify({ firstTokenDuration: 12, totalDuration: 20 }) })}\n\n` +
    "data: [DONE]\n\n"
  const stub = stubFetch(() => sseResponseOf(text))
  try {
    const loader = await loaderHook()(async () => AUTH)
    const res = await loader.fetch(`${loader.baseURL}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "m", stream: true, messages: [{ role: "user", content: "hi" }] }),
    })
    const out = await res.text()
    assert.match(out, /"content":"你"/)
    assert.match(out, /"content":"好"/)
    assert.ok(!out.includes("firstTokenDuration"), "元数据行必须被吞掉")
    assert.match(out, /data: \[DONE\]/)
  } finally {
    stub.restore()
  }
})

test("qoder loader: 流里出现错误帧 → 交一条 error chunk，客户端能看到原因", async () => {
  const text = `data: ${JSON.stringify({ statusCodeValue: 500, body: JSON.stringify({ error: { message: "upstream blew up" } }) })}\n\n`
  const stub = stubFetch(() => sseResponseOf(text))
  try {
    const loader = await loaderHook()(async () => AUTH)
    const res = await loader.fetch(`${loader.baseURL}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "m", stream: true, messages: [{ role: "user", content: "hi" }] }),
    })
    const out = await res.text()
    assert.match(out, /qoder_upstream_error/)
    assert.match(out, /upstream blew up/)
  } finally {
    stub.restore()
  }
})

test("qoder loader: 客户端要非流式时把流聚合成一个 chat.completion", async () => {
  const text =
    envelope(JSON.stringify({ id: "c1", created: 9, choices: [{ delta: { content: "早" } }] })) +
    envelope(JSON.stringify({ id: "c1", created: 9, choices: [{ delta: { content: "上好" } }] })) +
    envelope(JSON.stringify({ id: "c1", created: 9, choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } })) +
    "data: [DONE]\n\n"
  const stub = stubFetch(() => sseResponseOf(text))
  try {
    const loader = await loaderHook()(async () => AUTH)
    const res = await loader.fetch(`${loader.baseURL}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "m", stream: false, messages: [{ role: "user", content: "hi" }] }),
    })
    const body = await res.json()
    assert.equal(body.object, "chat.completion")
    assert.equal(body.choices[0].message.content, "早上好")
    assert.equal(body.choices[0].finish_reason, "stop")
    assert.equal(body.usage.total_tokens, 3)
    assert.equal(stub.calls[0].init.headers.accept, "text/event-stream", "上游永远走流式")
  } finally {
    stub.restore()
  }
})

test("qoder loader: 图像请求在本地就被拒（零出网）", async () => {
  const stub = stubFetch(() => new Response("should not be called", { status: 200 }))
  try {
    const loader = await loaderHook()(async () => AUTH)
    const res = await loader.fetch(`${loader.baseURL}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({
        model: "m",
        stream: true,
        messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "http://x/y.png" } }] }],
      }),
    })
    assert.equal(res.status, 403)
    assert.equal(stub.calls.length, 0, "本地拒绝就不该发请求")
  } finally {
    stub.restore()
  }
})

test("qoder aggregate: tool function.name 分片必须按到达顺序拼接", () => {
  const frames = [
    JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "t1", function: { name: "get_", arguments: "" } }] } }] }),
    JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "weather", arguments: "{}" } }] }, finish_reason: "tool_calls" }] }),
  ]
  const { completion } = aggregateFrames(frames, "qmodel")
  assert.equal(completion.choices[0].message.tool_calls[0].function.name, "get_weather")
})

test("qoder loader: 流式只有 [DONE] 时给 empty-stream 错误，不能伪装成功", async () => {
  const stub = stubFetch(() => sseResponseOf("data: [DONE]\n\n"))
  try {
    const loader = await loaderHook()(async () => AUTH)
    const res = await loader.fetch(`${loader.baseURL}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "m", stream: true, messages: [{ role: "user", content: "hi" }] }),
    })
    const out = await res.text()
    assert.match(out, /qoder_empty_stream/)
  } finally {
    stub.restore()
  }
})

test("qoder loader: 非流式只有 [DONE] 时给 503，不能伪造空 completion", async () => {
  const stub = stubFetch(() => sseResponseOf("data: [DONE]\n\n"))
  try {
    const loader = await loaderHook()(async () => AUTH)
    const res = await loader.fetch(`${loader.baseURL}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "m", stream: false, messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(res.status, 503)
    const body = await res.json()
    assert.equal(body.error.code, "qoder_empty_stream")
  } finally {
    stub.restore()
  }
})
