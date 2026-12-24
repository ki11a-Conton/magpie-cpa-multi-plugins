import { openAIChunk, sseResponse } from "../../core/sse.mjs"
import { jsonResponse } from "../../core/errors.mjs"
import { frameResponse } from "./errors.mjs"
import { carryCacheUsage } from "./cache-usage.mjs"

export async function* soloEvents(body) {
  if (!body) return
  const reader = body.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: false })
  let buffer = ""
  let event = ""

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

    }
  }
}

export function parseEvent(name, dataLine) {

  const out = { event: String(name ?? "").trim(), response: "", reasoning: "", toolCalls: null, usage: null, finishReason: "", errorCode: 0, errorMessage: "" }
  if (!dataLine) return out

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

export function normalizeToolCalls(list) {
  const items = Array.isArray(list) ? list : list && typeof list === "object" ? [list] : []
  if (!items.length) return null

  const out = []
  for (const call of items) {
    if (!call || typeof call !== "object") continue
    const fn = call.function_call ?? call.function
    if (!fn || typeof fn !== "object") continue

    const cleanFn = { name: String(fn.name ?? "") }
    if (typeof fn.arguments === "string") cleanFn.arguments = fn.arguments
    else if (fn.arguments && typeof fn.arguments === "object") cleanFn.arguments = JSON.stringify(fn.arguments)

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

export async function soloStream(upstream, opts) {
  const model = String(opts.model ?? "")
  const id = `chatcmpl-trae-${Date.now().toString(36)}`
  const created = Math.floor(Date.now() / 1000)
  const it = soloEvents(upstream.body)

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

export async function soloOnce(upstream, opts) {
  const model = String(opts.model ?? "")

  const content = []

  const reasoning = []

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

  const message = { role: "assistant", content: content.join("") }
  if (reasoning.length) message.reasoning_content = reasoning.join("")
  if (calls.size) {
    message.tool_calls = [...calls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, call]) => call)
  }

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
