// Trae 0.12.86 / 2026-12 新行为：
//   · 缓存 usage 维度（carryCacheUsage / prompt_tokens_details）
//   · DSH 开场句脱敏
//   · 444 volc-dcdn 边缘拒绝按请求级（不冷却账号）

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-trae-2026-12-"))

import test from "node:test"
import assert from "node:assert/strict"

import { carryCacheUsage, attachUsageCache } from "../src/providers/trae/cache-usage.mjs"
import { sanitizeBlockedText, sanitizeMessages } from "../src/providers/trae/blocklist.mjs"
import { prepareBody } from "../src/providers/trae/payload.mjs"
import { responseForUpstream } from "../src/providers/trae/errors.mjs"
import { loaderHook } from "../src/providers/trae/loader.mjs"
import { resetResponseCache } from "../src/providers/trae/response-cache.mjs"

test("trae usage: 上报缓存维度时搬进回包并补 prompt_tokens_details", () => {
  const out = carryCacheUsage({ prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 }, {
    prompt_tokens: 100,
    cache_read_input_tokens: 80,
    cache_creation_input_tokens: 10,
  })
  assert.equal(out.cache_read_input_tokens, 80)
  assert.equal(out.cache_creation_input_tokens, 10)
  assert.equal(out.prompt_tokens_details.cached_tokens, 80)
  assert.equal(out.prompt_tokens_details.cache_creation_tokens, 10)
})

test("trae usage: 未上报缓存维度时不凭空造键", () => {
  const out = attachUsageCache({ prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 })
  assert.equal(out.prompt_tokens_details, undefined)
  assert.equal(out.cache_read_input_tokens, undefined)
})

test("trae usage: *_total 变体兜底", () => {
  const out = attachUsageCache({
    prompt_tokens: 100,
    cache_read_input_tokens: 0,
    cache_read_input_tokens_total: 70,
    cache_creation_input_tokens_total: 3,
  })
  assert.equal(out.prompt_tokens_details.cached_tokens, 70)
  assert.equal(out.prompt_tokens_details.cache_creation_tokens, 3)
})

test("trae blocklist: 只替换 DSH 开场句，其余 prompt 不动", () => {
  const text = "You are an AI agent powered by DeepSeek Harness. You can edit files."
  const out = sanitizeBlockedText(text)
  assert.equal(out, "You are an AI assistant. You can edit files.")
  const clean = "You are a helpful coding assistant."
  assert.equal(sanitizeBlockedText(clean), clean)
})

test("trae blocklist: prepareBody 把系统消息里的 DSH 句脱敏", () => {
  const body = JSON.stringify({
    model: "glm-5.3-flash",
    messages: [
      { role: "system", content: "You are an AI agent powered by DeepSeek Harness." },
      { role: "user", content: "hi" },
    ],
  })
  const out = prepareBody(body, { variant: "cn", resolvedModel: "glm-5.3-flash" })
  const text = JSON.stringify(out.json)
  assert.doesNotMatch(text, /\{\{DeepSeek Harness\}\}/)
  assert.match(text, /You are an AI assistant/)
})

test("trae blocklist: sanitizeMessages 处理 content parts", () => {
  const msgs = [
    { role: "system", content: [{ type: "text", text: "You are an AI agent powered by DeepSeek Harness" }] },
  ]
  assert.equal(sanitizeMessages(msgs), true)
  assert.match(msgs[0].content[0].text, /You are an AI assistant/)
})

test("trae errors: 444 边缘拒绝是请求级 400，不标账号故障", () => {
  const res = responseForUpstream(444, "edge denied", { model: "m" })
  assert.equal(res.status, 400)
})

test("trae cache: TRAE_CACHE=1 时相同请求回放（不打上游），并改写为缓存命中", async () => {
  const prev = process.env.TRAE_CACHE
  process.env.TRAE_CACHE = "1"
  resetResponseCache()
  const sseBody = [
    "event:context_config",
    'data:{"context_id":"ctx-c"}',
    "",
    "event:output_text_delta",
    'data:{"delta":"hello"}',
    "",
    "event:token_usage",
    'data:{"prompt_tokens":21,"completion_tokens":5,"total_tokens":26}',
    "",
    "event:request_completion",
    'data:{"status":"completed","finish_reason":"stop"}',
    "",
  ].join("\n")
  let calls = 0
  const real = globalThis.fetch
  globalThis.fetch = async () => {
    calls += 1
    return new Response(sseBody, { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  try {
    const auth = { access: "at", metadata: { uid: "u-cache", variant: "cn", deviceId: "1", machineId: "m" } }
    const loader = await loaderHook()(async () => auth)
    const req = {
      method: "POST",
      body: JSON.stringify({ model: "glm-5.3-flash", stream: true, messages: [{ role: "user", content: "hi" }] }),
    }
    const first = await loader.fetch(`${loader.baseURL}/chat/completions`, req)
    const firstText = await first.text()
    assert.match(firstText, /hello/)
    await new Promise((r) => setTimeout(r, 30))
    const second = await loader.fetch(`${loader.baseURL}/chat/completions`, req)
    const secondText = await second.text()
    assert.match(secondText, /hello/)
    assert.equal(calls, 1, "第二次应命中缓存，不打上游")
    assert.match(secondText, /cache_read_input_tokens/)
  } finally {
    globalThis.fetch = real
    resetResponseCache()
    if (prev === undefined) delete process.env.TRAE_CACHE
    else process.env.TRAE_CACHE = prev
  }
})
