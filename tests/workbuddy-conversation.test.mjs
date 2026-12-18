// workbuddy 会话标识稳定性 + 缓存字段上报。
//
// 两件事都是 2026-12-18 实测出来的：
//   ① 会话 id 每次随机 → 上游提示词缓存永远 miss（hit=0，credit 0.09）；
//      复用同一套 → hit=2304/2433，credit 0.01。
//   ② 上游 usage 里本来就有 prompt_cache_hit_tokens / cache_read_input_tokens /
//      prompt_cache_write_tokens，以前 normalizeUsageFrame 只搬 prompt/completion/
//      total，导致**命中了也显示 0**，magpie 面板永远看不到缓存。

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-wb-conv-"))

import test from "node:test"
import assert from "node:assert/strict"

import { workbuddyPlugin } from "../src/providers/workbuddy/index.mjs"
import { conversationIds, sessionKeyFromHeaders } from "../src/providers/workbuddy/conversation.mjs"
import { chatHeaders } from "../src/providers/workbuddy/headers.mjs"

const AUTH = {
  access: "tok",
  refresh: "r",
  expires: 0,
  metadata: { uid: "uid-conv-1", region: "cn", domain: "copilot.tencent.com" },
}

const MESSAGES = [
  { role: "system", content: "你很会写代码。" },
  { role: "user", content: "帮我写一个冒泡排序" },
]

// ── 会话 id ─────────────────────────────────────────────────────────────────

test("workbuddy conversation: 同一账号同一对话 → id 完全稳定（缓存才可能命中）", () => {
  const a = conversationIds(AUTH, { messages: MESSAGES, officialMessageId: true })
  const b = conversationIds(AUTH, { messages: MESSAGES, officialMessageId: true })
  assert.equal(a.conversationId, b.conversationId)
  assert.equal(a.requestId, b.requestId)
  assert.equal(a.messageId, b.messageId)
  assert.match(a.conversationId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  assert.match(a.messageId, /^[0-9a-f]{32}$/, "CN 的 message id 是 32 位 hex")
})

test("workbuddy conversation: 不同账号绝不共用 id（社区口径：never under two X-User-Ids）", () => {
  const other = { ...AUTH, metadata: { ...AUTH.metadata, uid: "uid-conv-2" } }
  const a = conversationIds(AUTH, { messages: MESSAGES })
  const b = conversationIds(other, { messages: MESSAGES })
  assert.notEqual(a.conversationId, b.conversationId)
  assert.notEqual(a.requestId, b.requestId)
})

test("workbuddy conversation: 入站 session 头优先，不同 session 得到不同会话", () => {
  const withSession = conversationIds(AUTH, { headers: { "x-session-id": "sess-1" }, messages: MESSAGES })
  assert.equal(withSession.keyed, "session")
  const other = conversationIds(AUTH, { headers: { "x-session-id": "sess-2" }, messages: MESSAGES })
  assert.notEqual(withSession.conversationId, other.conversationId)
  // 同一 session、后续轮次：conversation 不变，request id 变
  const next = conversationIds(AUTH, {
    headers: { "x-session-id": "sess-1" },
    messages: [...MESSAGES, { role: "assistant", content: "好" }, { role: "user", content: "再来一版" }],
  })
  assert.equal(next.conversationId, withSession.conversationId)
  assert.notEqual(next.requestId, withSession.requestId)
})

test("workbuddy conversation: 没有 session 也没有 user 消息时按账号稳定（不随机）", () => {
  const a = conversationIds(AUTH, { messages: [] })
  const b = conversationIds(AUTH, { messages: [] })
  assert.equal(a.keyed, "none")
  assert.equal(a.conversationId, b.conversationId)
})

test("workbuddy conversation: sessionKeyFromHeaders 认 Headers 与普通对象", () => {
  assert.match(sessionKeyFromHeaders(new Headers({ "x-conversation-id": "abc" })), /^x-conversation-id:abc$/)
  assert.match(sessionKeyFromHeaders({ "X-Session-Id": "xyz" }), /^x-session-id:xyz$/)
  assert.equal(sessionKeyFromHeaders({}), "")
})

test("workbuddy conversation: chatHeaders 用给定会话 id，缺省才随机", () => {
  const conv = { conversationId: "c-1", requestId: "r-1", messageId: "m-1" }
  const h = chatHeaders(AUTH, { conversation: conv })
  assert.equal(h["x-conversation-id"], "c-1")
  assert.equal(h["x-conversation-request-id"], "r-1")
  assert.equal(h["x-conversation-message-id"], "m-1")
  assert.equal(h["x-request-id"], "m-1", "X-Request-ID 必须等于 Message-ID")
  const auto = chatHeaders(AUTH)
  assert.notEqual(auto["x-conversation-id"], auto["x-conversation-request-id"])
})

test("workbuddy conversation: loader 把稳定会话 id 带进上游请求", async () => {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), headers: init?.headers ?? {} })
    const body =
      'data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":1,"total_tokens":11,"prompt_cache_hit_tokens":6,"prompt_cache_miss_tokens":4}}\n\n' +
      "data: [DONE]\n\n"
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  try {
    const hooks = await workbuddyPlugin()({})
    const loader = await hooks.auth.loader(async () => AUTH)
    for (let i = 0; i < 2; i++) {
      await (
        await loader.fetch(`${loader.baseURL}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "deepseek-v4.1-flash", stream: false, messages: MESSAGES }),
        })
      ).text()
    }
    assert.equal(calls.length, 2)
    assert.equal(
      calls[0].headers["x-conversation-id"],
      calls[1].headers["x-conversation-id"],
      "两次同一对话必须用同一个 conversation id",
    )
  } finally {
    globalThis.fetch = original
  }
})

// ── usage 里的缓存字段 ───────────────────────────────────────────────────────

test("workbuddy usage: 上游的缓存字段归一到 cached_tokens / cache_write_tokens", async () => {
  const original = globalThis.fetch
  const usage = {
    prompt_tokens: 100,
    completion_tokens: 5,
    total_tokens: 105,
    prompt_cache_hit_tokens: 80,
    prompt_cache_miss_tokens: 20,
    prompt_cache_write_tokens: 16,
    cache_read_input_tokens: 0,
    credit: 0.01,
  }
  globalThis.fetch = async () =>
    new Response(
      `data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}],"usage":${JSON.stringify(usage)}}\n\ndata: [DONE]\n\n`,
      { status: 200, headers: { "content-type": "text/event-stream" } },
    )
  try {
    const hooks = await workbuddyPlugin()({})
    const loader = await hooks.auth.loader(async () => AUTH)
    const res = await loader.fetch(`${loader.baseURL}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4.1-flash", stream: false, messages: MESSAGES }),
    })
    const json = await res.json()
    assert.equal(json.usage.prompt_tokens_details.cached_tokens, 80)
    assert.equal(json.usage.prompt_tokens_details.cache_write_tokens, 16)
    assert.equal(json.usage.prompt_tokens_details.cache_miss_tokens, 20)
    assert.equal(json.usage.credit, 0.01)
  } finally {
    globalThis.fetch = original
  }
})

test("workbuddy usage: Anthropic 拼写的缓存字段也认（cache_read / cache_creation）", async () => {
  const original = globalThis.fetch
  const usage = {
    prompt_tokens: 50,
    completion_tokens: 2,
    total_tokens: 52,
    cache_read_input_tokens: 40,
    cache_creation_input_tokens: 10,
  }
  globalThis.fetch = async () =>
    new Response(
      `data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}],"usage":${JSON.stringify(usage)}}\n\ndata: [DONE]\n\n`,
      { status: 200, headers: { "content-type": "text/event-stream" } },
    )
  try {
    const hooks = await workbuddyPlugin()({})
    const loader = await hooks.auth.loader(async () => AUTH)
    const res = await loader.fetch(`${loader.baseURL}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4.1-flash", stream: false, messages: MESSAGES }),
    })
    const json = await res.json()
    assert.equal(json.usage.prompt_tokens_details.cached_tokens, 40)
    assert.equal(json.usage.prompt_tokens_details.cache_write_tokens, 10)
  } finally {
    globalThis.fetch = original
  }
})