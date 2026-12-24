import { openAIChunk, sseResponse } from "../../core/sse.mjs"
import { jsonResponse } from "../../core/errors.mjs"
import { parseJson, truncate } from "./util.mjs"
import { frameError } from "./errors.mjs"

export async function* sseFrames(body) {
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

          if (data.length || event === "error") yield { event, data: data.join("\n") }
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
        if (t.startsWith("{") || t.startsWith("[")) yield { event: "", data: t }
      }
    }
    buffer += decoder.decode()
    const tail = buffer.trim()
    if (tail) {
      if (tail.startsWith("data:")) data.push(tail.slice(5).replace(/^ /, ""))
      else if (tail.startsWith("{")) yield { event: "", data: tail }
    }
    if (data.length || event === "error") yield { event, data: data.join("\n") }
  } finally {
    try {
      reader.releaseLock()
    } catch {

    }
  }
}

export async function chatStream(upstream, opts) {
  const model = String(opts.model ?? "")
  const id = `chatcmpl-wb-${Date.now().toString(36)}`
  const created = Math.floor(Date.now() / 1000)
  const it = sseFrames(upstream.body)

  const buffered = []
  let started = false
  let lastUsage = null

  for (;;) {
    const step = await it.next()
    if (step.done) break
    const { event, data } = step.value
    const payload = String(data ?? "").trim()
    if (payload === "[DONE]") {
      break
    }
    if (event === "error") {
      const err = frameError(parseJson(payload)) ?? { code: 0, message: truncate(payload, 240) || "上游流内错误" }
      return opts.onError ? opts.onError(err) : jsonResponse({ error: { type: "upstream_error", code: "stream_error", message: err.message } }, 400)
    }
    const frame = parseJson(payload)
    if (!frame) continue
    const err = frameError(frame)
    if (err) {
      return opts.onError
        ? opts.onError(err)
        : jsonResponse({ error: { type: "upstream_error", code: "stream_error", message: err.message } }, 400)
    }
    if (frame.usage) lastUsage = frame.usage
    if (answers(frame)) {
      buffered.push(frame)
      started = true
      break
    }
    buffered.push(frame)
  }

  if (!started) {

    return jsonResponse(
      {
        error: {
          type: "upstream_error",
          code: "empty_stream",
          message: `上游返回了 200 但流里没有任何正文（模型 ${model || "?"}）。请重试或换模型。`,
        },
      },
      400,
    )
  }

  async function* emit() {
    let roleSent = false
    let finishSent = false
    const toolSeen = new Set()
    for (const frame of buffered) {
      const out = normalizeFrame(frame, { id, created, model, roleSent, toolSeen })
      if (out.roleSent) roleSent = true
      if (out.frame) yield out.frame
      if (out.finish) finishSent = true
      if (frame.usage) lastUsage = frame.usage
    }
    for (;;) {
      const step = await it.next()
      if (step.done) break
      const { event, data } = step.value
      const payload = String(data ?? "").trim()
      if (payload === "[DONE]") break
      if (event === "error") {
        const err = frameError(parseJson(payload)) ?? { code: 0, message: truncate(payload, 240) || "上游流内错误" }
        yield { error: { message: err.message, code: err.code, type: "api_error" } }
        break
      }
      const frame = parseJson(payload)
      if (!frame) continue
      const err = frameError(frame)
      if (err) {
        yield { error: { message: err.message, code: err.code, type: "api_error" } }
        break
      }
      if (frame.usage) lastUsage = frame.usage
      const out = normalizeFrame(frame, { id, created, model, roleSent, toolSeen })
      if (out.roleSent) roleSent = true
      if (out.frame) yield out.frame
      if (out.finish) finishSent = true
      if (frame.choices?.[0]?.finish_reason) finishSent = true
    }
    if (!finishSent) {
      yield openAIChunk({ id, model, created, delta: {}, finish_reason: "stop" })
    }
    const usage = normalizeUsageFrame(lastUsage)
    if (usage) yield { ...openAIChunk({ id, model, created, delta: {} }), choices: [], usage }
  }

  return sseResponse(emit(), { headers: { "x-magpie-provider": "cpa-workbuddy" } })
}

export async function chatOnce(upstream, opts) {
  const model = String(opts.model ?? "")
  const id = `chatcmpl-wb-${Date.now().toString(36)}`
  const created = Math.floor(Date.now() / 1000)

  const content = []

  const reasoning = []

  const calls = new Map()
  let finish = null
  let usage = null
  let answered = false

  for await (const { event, data } of sseFrames(upstream.body)) {
    const payload = String(data ?? "").trim()
    if (payload === "[DONE]") break
    if (event === "error") {
      const err = frameError(parseJson(payload)) ?? { code: 0, message: truncate(payload, 240) || "上游流内错误" }
      return opts.onError
        ? opts.onError(err)
        : jsonResponse({ error: { type: "upstream_error", code: "stream_error", message: err.message } }, 400)
    }
    const frame = parseJson(payload)
    if (!frame) continue
    const err = frameError(frame)
    if (err) {
      return opts.onError
        ? opts.onError(err)
        : jsonResponse({ error: { type: "upstream_error", code: "stream_error", message: err.message } }, 400)
    }
    if (frame.usage) usage = frame.usage
    const choice = frame.choices?.[0]
    if (!choice) continue
    const delta = choice.delta ?? {}
    if (typeof delta.content === "string" && delta.content) {
      content.push(delta.content)
      answered = true
    }
    if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
      reasoning.push(delta.reasoning_content)
      answered = true
    }
    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) {
      for (const call of delta.tool_calls) mergeToolCall(calls, call)
      answered = true
    }
    if (choice.finish_reason) finish = choice.finish_reason
  }

  if (!answered && !content.length) {
    return jsonResponse(
      {
        error: {
          type: "upstream_error",
          code: "empty_stream",
          message: `上游返回了 200 但流里没有任何正文（模型 ${model || "?"}）。请重试或换模型。`,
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
      .map(([, c]) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.arguments } }))
  }

  const out = {
    id,
    object: "chat.completion",
    created,
    model,
    choices: [{ index: 0, message, finish_reason: calls.size && (!finish || finish === "stop") ? "tool_calls" : finish ?? "stop" }],
  }
  const u = normalizeUsageFrame(usage)
  if (u) out.usage = u
  return jsonResponse(out, 200)
}

function answers(frame) {
  const delta = frame?.choices?.[0]?.delta
  if (!delta) return false
  if (typeof delta.content === "string" && delta.content.length) return true
  if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length) return true
  if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) return true
  return false
}

function normalizeFrame(frame, ctx) {
  const choice = frame?.choices?.[0]
  if (!choice) {

    return { frame: null, roleSent: false, finish: false }
  }
  const index = Number.isFinite(choice.index) ? Number(choice.index) : 0
  const delta = { ...(choice.delta ?? {}) }
  if (Array.isArray(delta.tool_calls) && !delta.tool_calls.length) delete delta.tool_calls
  if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) ctx.toolSeen?.add(index)

  const upstreamFinish = choice.finish_reason ?? null
  const finishReason = upstreamFinish === "stop" && ctx.toolSeen?.has(index) ? "tool_calls" : upstreamFinish

  const choices = [{ index, delta, finish_reason: finishReason }]

  const out = {
    id: ctx.id,
    object: "chat.completion.chunk",
    created: ctx.created,
    model: frame.model || ctx.model,
    choices,
  }
  if (frame.usage) out.usage = normalizeUsageFrame(frame.usage)
  return { frame: out, roleSent: Boolean(delta.role), finish: Boolean(finishReason) }
}

function normalizeUsageFrame(usage) {
  if (!usage || typeof usage !== "object") return undefined
  const prompt = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0)
  const completion = Number(usage.completion_tokens ?? usage.output_tokens ?? 0)
  const total = Number(usage.total_tokens ?? prompt + completion)

  const out = {
    prompt_tokens: Number.isFinite(prompt) ? prompt : 0,
    completion_tokens: Number.isFinite(completion) ? completion : 0,
    total_tokens: Number.isFinite(total) ? total : 0,
  }
  const reasoning = Number(usage.completion_tokens_details?.reasoning_tokens ?? usage.reasoning_tokens ?? NaN)
  if (Number.isFinite(reasoning)) out.completion_tokens_details = { reasoning_tokens: reasoning }

  const firstNum = (...values) => {
    for (const v of values) {
      const n = Number(v)
      if (Number.isFinite(n) && n > 0) return n
    }
    return 0
  }
  const cached =
    firstNum(
      usage.prompt_tokens_details?.cached_tokens,
      usage.prompt_cache_hit_tokens,
      usage.cache_read_input_tokens,
      usage.cached_tokens,
      usage.prompt_tokens_details?.cache_read,
    ) ||

    (usage.prompt_cache_hit_tokens !== undefined || usage.cache_read_input_tokens !== undefined ? 0 : undefined)
  const written =
    firstNum(
      usage.prompt_tokens_details?.cache_write_tokens,
      usage.prompt_cache_write_tokens,
      usage.cache_creation_input_tokens,
      usage.cache_creation_tokens,
    ) ||
    (usage.prompt_cache_write_tokens !== undefined || usage.cache_creation_input_tokens !== undefined ? 0 : undefined)

  if (cached !== undefined || written !== undefined) {
    out.prompt_tokens_details = {
      ...(cached !== undefined ? { cached_tokens: cached } : {}),
      ...(written !== undefined ? { cache_write_tokens: written } : {}),
    }
  }

  const miss = firstNum(usage.prompt_cache_miss_tokens)
  if (miss > 0) out.prompt_tokens_details = { ...(out.prompt_tokens_details ?? {}), cache_miss_tokens: miss }
  const credit = Number(usage.credit)
  if (Number.isFinite(credit)) out.credit = credit
  return out
}

function mergeToolCall(calls, delta) {
  if (!delta || typeof delta !== "object") return
  const index = Number.isFinite(delta.index) ? Number(delta.index) : 0
  const cur = calls.get(index) ?? { id: "", name: "", arguments: "" }
  if (delta.id && !cur.id) cur.id = delta.id
  const fn = delta.function ?? {}
  if (fn.name) cur.name += fn.name
  if (typeof fn.arguments === "string") cur.arguments += fn.arguments
  calls.set(index, cur)
}