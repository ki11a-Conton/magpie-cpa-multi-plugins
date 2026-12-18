// Qoder 10605 排队票据 / 115 agent 限额（qoder-patched-source 0.8.70，2026-12）。
// 全程假 fetch、不出网。

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-qoder-queue-"))

import test from "node:test"
import assert from "node:assert/strict"

import { loaderHook } from "../src/providers/qoder/loader.mjs"
import {
  parseQueueSignal,
  queueRetryContinue,
  queueWaitForSignal,
  queueLimitLine,
  _resetQueuePacing,
} from "../src/providers/qoder/queue.mjs"
import { parseAgentLimit, agentLimitMessage } from "../src/providers/qoder/agent-limit.mjs"

const AUTH = { access: "dt-test", metadata: { region: "cn", uid: "u-queue", userType: "personal_standard" } }

function installFetch(handler) {
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    calls.push({ url: typeof input === "string" ? input : input?.url, init })
    return handler({ url: String(input), init, call: calls.length })
  }
  return {
    calls,
    restore() {
      globalThis.fetch = real
    },
  }
}

function sse(text) {
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } })
}

function queueTicket({ queueCount = 0, waitTime = 30, retryAfterSeconds = 30, modelKey = "qmodel" } = {}) {
  const inner = {
    isQueued: true,
    modelKey,
    queueType: "p3",
    queueCount,
    retryAfterSeconds,
    waitTime,
    serviceAvailable: false,
    subCode: "RESOURCE_LIMIT",
  }
  return {
    code: "10605",
    subCode: "RESOURCE_LIMIT",
    message: JSON.stringify(inner),
  }
}

function envelopeFrame(body, statusCodeValue = 403) {
  return `data: ${JSON.stringify({ statusCodeValue, body })}\n\n`
}

function okFrames(text = "hi") {
  const chunk = { choices: [{ index: 0, delta: { content: text } }] }
  return (
    `data: ${JSON.stringify({ statusCodeValue: 200, body: JSON.stringify(chunk) })}\n\n` +
    `data: ${JSON.stringify({ statusCodeValue: 200, body: "[DONE]" })}\n\n`
  )
}

async function runChat({ stream = true, bodyObj } = {}) {
  const loader = await loaderHook()(async () => AUTH)
  const req = {
    model: "qmodel",
    stream,
    messages: [{ role: "user", content: "hi" }],
    ...(bodyObj ?? {}),
  }
  return loader.fetch(`${loader.baseURL}/chat/completions`, {
    method: "POST",
    body: JSON.stringify(req),
    headers: { "content-type": "application/json" },
  })
}

test("queue: 解析嵌套 10605 票据（code/subCode/queueCount/retryAfter）", () => {
  const sig = parseQueueSignal(JSON.stringify(queueTicket({ queueCount: 0, waitTime: 30, retryAfterSeconds: 30 })))
  assert.equal(sig.detected, true)
  assert.equal(sig.queueDepth, 0)
  assert.equal(sig.depthSeen, true)
  assert.equal(sig.emptyQueue, true)
  assert.equal(sig.retryAfterMs, 700, "队头票据按 700ms 快速重试")
  assert.equal(sig.modelKey, "qmodel")
  assert.equal(sig.subCode, "RESOURCE_LIMIT")
  assert.match(queueLimitLine(sig), /queue_limit/)
})

test("queue: 深队列（queueCount 100）不等待；浅队列（queueCount 2）允许等待", () => {
  const deep = parseQueueSignal(JSON.stringify(queueTicket({ queueCount: 100, waitTime: 60, retryAfterSeconds: 60 })))
  assert.equal(queueRetryContinue(0, 0, deep), false, "深队列直接快速失败")

  _resetQueuePacing()
  const shallow = parseQueueSignal(JSON.stringify(queueTicket({ queueCount: 2, waitTime: 60, retryAfterSeconds: 60 })))
  assert.equal(queueRetryContinue(0, 0, shallow), true, "浅队列可等")
  assert.equal(queueWaitForSignal(shallow), 60_000)
})

test("queue: 无票据的普通 403 不识别为 queue", () => {
  assert.equal(parseQueueSignal(JSON.stringify({ code: 403, message: "forbidden" })).detected, false)
})

test("agent limit: 解析 115 与 agentLimitResetTime（含嵌套引号）", () => {
  const raw = `{"code":"115","message":"{\\"agentLimitResetTime\\":1796288566216}"}`
  const lim = parseAgentLimit(raw)
  assert.ok(lim)
  assert.equal(new Date(lim.resetAt).toISOString(), "2026-12-03T09:02:46.216Z")
  assert.match(agentLimitMessage(lim), /agent 限额已用尽/)
  assert.match(agentLimitMessage(lim), /2026-12-03 17:02:46/)
})

test("agent limit: 非 115 载荷不识别", () => {
  assert.equal(parseAgentLimit(`{"code":"10605","message":"queued"}`), null)
})

test("loader stream: 队头票据 → 等待后自动重试，第二次成功", async () => {
  _resetQueuePacing()
  const stub = installFetch(({ call }) => {
    if (call === 1) return sse(envelopeFrame(queueTicket({ queueCount: 0 })))
    return sse(okFrames("hi"))
  })
  try {
    const res = await runChat({ stream: true })
    assert.equal(res.status, 200)
    const text = await res.text()
    assert.match(text, /hi/)
    assert.equal(stub.calls.length, 2, "第一次 10605 → 重试一次成功")
  } finally {
    stub.restore()
  }
})

test("loader non-stream: 深队列 10605 → 快速失败为 503 + qoder_queue_limit（不等待）", async () => {
  _resetQueuePacing()
  const stub = installFetch(() => {
    return new Response(JSON.stringify(queueTicket({ queueCount: 100, waitTime: 60, retryAfterSeconds: 60 })), {
      status: 403,
      headers: { "content-type": "application/json" },
    })
  })
  try {
    const started = Date.now()
    const res = await runChat({ stream: false })
    const elapsed = Date.now() - started
    assert.equal(res.status, 503)
    assert.equal(res.headers.get("x-upstream-status"), "403")
    const body = await res.json()
    assert.equal(body.error.code, "qoder_queue_limit")
    assert.match(body.error.message, /10605|排队/)
    assert.ok(elapsed < 2000, `不应真的等 60s（实际 ${elapsed}ms）`)
    assert.equal(stub.calls.length, 1, "超出耐心上限不重试")
  } finally {
    stub.restore()
  }
})

test("loader stream: SSE 帧内 115 agent 限额 → 429 可读错误，带重置时间", async () => {
  _resetQueuePacing()
  const agentBody = { code: "115", message: JSON.stringify({ agentLimitResetTime: 1796288566216 }) }
  const stub = installFetch(() => sse(envelopeFrame(agentBody, 403)))
  try {
    const res = await runChat({ stream: true })
    assert.equal(res.status, 429)
    const body = await res.json()
    assert.equal(body.error.code, "qoder_agent_limit")
    assert.match(body.error.message, /115/)
    assert.match(body.error.message, /2026-12-03 17:02:46/)
    assert.ok(Number(res.headers.get("retry-after")) > 0)
  } finally {
    stub.restore()
  }
})

test("loader: 普通 5xx 仍只做一次本地重试", async () => {
  _resetQueuePacing()
  const stub = installFetch(({ call }) => {
    if (call === 1) return new Response("upstream down", { status: 500 })
    return sse(okFrames("ok"))
  })
  try {
    const res = await runChat({ stream: true })
    assert.equal(res.status, 200)
    assert.equal(stub.calls.length, 2)
  } finally {
    stub.restore()
  }
})
