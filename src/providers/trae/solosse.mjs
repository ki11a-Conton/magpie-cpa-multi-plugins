// SOLO SSE（`llm_utils_chat`）→ OpenAI SSE。
//
// 上游事件（upstream/solosse.go:1-46 的头部注释给了真实样本）：
//
//   event:metadata     data: {...}                  会话建立
//   event:timing_cost  data: {...}                  耗时
//   event:output       data: {"response":"增量","reasoning_content":"思考增量",
//                             "tool_calls":[...]}
//   event:extra_info   data: {...}
//   event:token_usage  data: {"prompt_tokens":21,"completion_tokens":142,...}
//   event:done         data: {"finish_reason":"stop"}
//   event:error        data: {"code":4001,"message":"..."}
//
// 两条比转换本身更重要的：
//   ① **先看再说**：上游先发 metadata/timing，真正的失败常在第一个 output 之前到达。
//      交回 Response 之前先读到「有内容的 output」或错误帧 —— 否则宿主会把 4001
//      记成一次成功的空回答（v0.12.37 的 SOLO 全模型 4001 就是这个形状）。
//   ② tool_calls 里的 `function_call` 要翻回 OpenAI 的 `function`，并丢掉
//      namespace / partial_arguments 这类上游私货（sse_convert.go:63-75）。

import { openAIChunk, sseResponse } from "../../core/sse.mjs"
import { jsonResponse } from "../../core/errors.mjs"
import { frameResponse } from "./errors.mjs"
import { truncate } from "./util.mjs"
import { carryCacheUsage } from "./cache-usage.mjs"

/**
 * 逐条解析上游 SSE（支持 `data:` 定界与裸 JSON 行）。
 * @param {ReadableStream<Uint8Array>|null} body
 */
export async function* soloEvents(body) {
  if (!body) return
  const reader = body.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: false })
  let buffer = ""
  let event = ""
  /** @type {string[]} */
  let data = []
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let idx
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, "")
        buffer = buffer.slice(idx + 1)
        if (line === "") {
          if (event || data.length) yield parseEvent(event, data.join("\n"))
          event = ""
          data = []
          continue
        }
        if (line.startsWith(":")) continue
        if (line.startsWith("event:")) {
          event = line.slice(6).trim()
          continue
        }
        if (line.startsWith("data:")) {
          data.push(line.slice(5).replace(/^ /, ""))
          continue
        }
        const t = line.trim()
        if (t.startsWith("{")) yield parseEvent(event, t)
      }
    }
    buffer += decoder.decode()
    const tail = buffer.trim()
    if (tail.startsWith("data:")) data.push(tail.slice(5).replace(/^ /, ""))
    if (event || data.length) yield parseEvent(event, data.join("\n"))
  } finally {
    try {
      reader.releaseLock()
    } catch {
      /* already released */
    }
  }
}

/**
 * 一条 SOLO 事件（upstream/solosse.go:109-144 的归一化）。
 * @param {string} name
 * @param {string} dataLine
 */
export function parseEvent(name, dataLine) {
  /** @type {any} */
  const out = { event: String(name ?? "").trim(), response: "", reasoning: "", toolCalls: null, usage: null, finishReason: "", errorCode: 0, errorMessage: "" }
  if (!dataLine) return out
  /** @type {any} */
  let raw
  try {
    raw = JSON.parse(dataLine)
  } catch {
    return out
  }
  if (!raw || typeof raw !== "object") return out
  switch (out.event) {
    case "output":
      if (typeof raw.response === "string") out.response = raw.response
      if (typeof raw.reasoning_content === "string") out.reasoning = raw.reasoning_content
      if ((Array.isArray(raw.tool_calls) && raw.tool_calls.length) || (raw.tool_calls && typeof raw.tool_calls === "object")) {
        out.toolCalls = raw.tool_calls
      }
      break
    case "token_usage":
      out.usage = raw
      break
    case "done":
      if (typeof raw.finish_reason === "string") out.finishReason = raw.finish_reason
      break
    case "error":
      out.errorCode = Number(raw.code ?? 0) || 0
      out.errorMessage = String(raw.message ?? raw.msg ?? "")
      break
    default:
      break
  }
  return out
}

/** 只保留 OpenAI 认的 tool_call 字段。 */
export function normalizeToolCalls(list) {
  const items = Array.isArray(list) ? list : list && typeof list === "object" ? [list] : []
  if (!items.length) return null
  /** @type {any[]} */
  const out = []
  for (const call of items) {
    if (!call || typeof call !== "object") continue
    const fn = call.function_call ?? call.function
    if (!fn || typeof fn !== "object") continue
    /** @type {any} */
    const cleanFn = { name: String(fn.name ?? "") }
    if (typeof fn.arguments === "string") cleanFn.arguments = fn.arguments
    else if (fn.arguments && typeof fn.arguments === "object") cleanFn.arguments = JSON.stringify(fn.arguments)
    /** @type {any} */
    const out2 = { type: "function", function: cleanFn }
    if (call.id) out2.id = call.id
    if (Number.isFinite(call.index)) out2.index = call.index
    out.push(out2)
  }
  return out.length ? out : null
}

function usageFrame(usage) {
  if (!usage || typeof usage !== "object") return undefined
  const prompt = Number(usage.prompt_tokens ?? 0)
  const completion = Number(usage.completion_tokens ?? 0)
  const total = Number(usage.total_tokens ?? prompt + completion)
  /** @type {any} */
  const out = carryCacheUsage(
    {
      prompt_tokens: Number.isFinite(prompt) ? prompt : 0,
      completion_tokens: Number.isFinite(completion) ? completion : 0,
      total_tokens: Number.isFinite(total) ? total : 0,
    },
    usage,
  )
  const reasoning = Number(usage.reasoning_tokens ?? NaN)
  if (Number.isFinite(reasoning)) out.completion_tokens_details = { reasoning_tokens: reasoning }
  return out
}

/**
 * 流式：上游 SOLO SSE → OpenAI SSE。错误帧在首段正文前 → 给真正的错误状态。
 *
 * @param {Response} upstream
 * @param {{ model: string }} opts
 * @returns {Promise<Response>}
 */
export async function soloStream(upstream, opts) {
  const model = String(opts.model ?? "")
  const id = `chatcmpl-trae-${Date.now().toString(36)}`
  const created = Math.floor(Date.now() / 1000)
  const it = soloEvents(upstream.body)

  /** @type {any[]} */
  const buffered = []
  let started = false

  for (;;) {
    const step = await it.next()
    if (step.done) break
    const ev = step.value
    if (ev.event === "error") return frameResponse({ code: ev.errorCode, message: ev.errorMessage })
    if (ev.event === "output") {
      const calls = normalizeToolCalls(ev.toolCalls)
      if (ev.response || ev.reasoning || calls) {
        buffered.push(ev)
        started = true
        break
      }
    }
    // metadata / timing_cost / 空 output：留着不吐，等正文或错误
  }

  if (!started) {
    return jsonResponse(
      {
        error: {
          type: "upstream_error",
          code: "empty_stream",
          message: `Trae 返回了 200 但流里没有任何正文（模型 ${model || "?"}）。请重试或换模型。`,
        },
      },
      400,
    )
  }

  async function* emit() {
    yield openAIChunk({ id, model, created, delta: { role: "assistant" } })
    let finish = "stop"
    let usage = null
    let done = false

    const emitEvent = (ev) => {
      if (ev.event === "output") {
        const calls = normalizeToolCalls(ev.toolCalls)
        /** @type {any} */
        const delta = {}
        if (ev.response) delta.content = ev.response
        if (ev.reasoning) delta.reasoning_content = ev.reasoning
        if (calls) delta.tool_calls = calls
        return openAIChunk({ id, model, created, delta })
      }
      return null
    }

    for (const ev of buffered) {
      const frame = emitEvent(ev)
      if (frame) yield frame
    }

    for (;;) {
      const step = await it.next()
      if (step.done) break
      const ev = step.value
      if (ev.event === "error") {
        yield { error: { message: ev.errorMessage || "上游流内错误", code: ev.errorCode, type: "api_error" } }
        done = true
        break
      }
      if (ev.event === "token_usage") {
        usage = ev.usage
        continue
      }
      if (ev.event === "done") {
        finish = ev.finishReason || "stop"
        done = true
        break
      }
      const frame = emitEvent(ev)
      if (frame) yield frame
    }

    if (!done) finish = finish || "stop"
    yield openAIChunk({ id, model, created, delta: {}, finish_reason: finish })
    const u = usageFrame(usage)
    if (u) yield { ...openAIChunk({ id, model, created, delta: {} }), choices: [], usage: u }
  }

  return sseResponse(emit(), { headers: { "x-magpie-provider": "cpa-trae" } })
}

/**
 * 非流式：把 SOLO 流聚合成一个 chat.completion。
 * @param {Response} upstream
 * @param {{ model: string }} opts
 */
export async function soloOnce(upstream, opts) {
  const model = String(opts.model ?? "")
  /** @type {string[]} */
  const content = []
  /** @type {string[]} */
  const reasoning = []
  /** @type {Map<number, any>} */
  const calls = new Map()
  let finish = ""
  let usage = null
  let answered = false

  for await (const ev of soloEvents(upstream.body)) {
    if (ev.event === "error") return frameResponse({ code: ev.errorCode, message: ev.errorMessage })
    if (ev.event === "token_usage") {
      usage = ev.usage
      continue
    }
    if (ev.event === "done") {
      finish = ev.finishReason || "stop"
      break
    }
    if (ev.event !== "output") continue
    if (ev.response) {
      content.push(ev.response)
      answered = true
    }
    if (ev.reasoning) {
      reasoning.push(ev.reasoning)
      answered = true
    }
    const normalized = normalizeToolCalls(ev.toolCalls)
    if (normalized) {
      for (const call of normalized) {
        const index = Number.isFinite(call.index) ? Number(call.index) : 0
        const cur = calls.get(index) ?? { type: "function", function: { name: "", arguments: "" } }
        if (call.id) cur.id = call.id
        if (call.type) cur.type = call.type
        if (call.index !== undefined) cur.index = call.index
        if (call.function.name) cur.function.name = call.function.name
        if (call.function.arguments) cur.function.arguments += call.function.arguments
        calls.set(index, cur)
      }
      answered = true
    }
  }

  if (!answered) {
    return jsonResponse(
      {
        error: {
          type: "upstream_error",
          code: "empty_stream",
          message: `Trae 返回了 200 但流里没有任何正文（模型 ${model || "?"}）。请重试或换模型。`,
        },
      },
      400,
    )
  }

  /** @type {any} */
  const message = { role: "assistant", content: content.join("") }
  if (reasoning.length) message.reasoning_content = reasoning.join("")
  if (calls.size) {
    message.tool_calls = [...calls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, call]) => call)
  }
  /** @type {any} */
  const out = {
    id: `chatcmpl-trae-${Date.now().toString(36)}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: finish || (calls.size ? "tool_calls" : "stop"),
      },
    ],
  }
  const u = usageFrame(usage)
  if (u) out.usage = u
  return jsonResponse(out, 200)
}

/** 流内错误的可读文案（诊断用）。 */
export function describeFrameError(err) {
  return `code=${err?.code ?? "?"} ${truncate(err?.message ?? "", 160)}`
}