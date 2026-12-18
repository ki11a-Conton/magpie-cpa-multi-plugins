// SSE：上游帧 → OpenAI 帧。
//
// 上游 `/v2/chat/completions` 本来就是 OpenAI SSE，但有三种脏形状必须挡：
//   ① `event:error` 行（没有 data）—— 传输层 200，业务层失败
//   ② 200 + `{"code":6004,...}` / `{"error":{...}}` 的错误帧
//   ③ 没有 SSE 定界的裸 JSON 行
//
// 还有一条比上面三条更重要的：**先看再说**（Go 的 stream head gate）。
// 上游习惯先发一个只有 role 的空帧，真正的失败常常在「第一段正文之前」到达。
// 如果直接把 200 转给宿主，宿主会当成一次「成功但空回答」记下来。所以这里在
// 交回 Response **之前**先读到第一个有内容的帧（或错误帧）：错误帧 → 返回真正的
// 错误状态；没有正文就结束 → 返回 400 空流错误。
//
// 依据：stream.go:213-460（pumpUpstreamStream / streamChunkAnswers）、
//       stream.go:782-821（workBuddyStreamFrame）。

import { openAIChunk, sseResponse } from "../../core/sse.mjs"
import { jsonResponse } from "../../core/errors.mjs"
import { parseJson, truncate } from "./util.mjs"
import { frameError } from "./errors.mjs"

/**
 * 逐帧读上游 body。容忍 SSE 定界和裸 JSON 行两种形状。
 * @param {ReadableStream<Uint8Array>|null} body
 * @returns {AsyncGenerator<{ event: string, data: string }>}
 */
export async function* sseFrames(body) {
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
          // event:error 可以没有 data；空 data 也仍是终止错误帧。
          if (data.length || event === "error") yield { event, data: data.join("\n") }
          event = ""
          data = []
          continue
        }
        if (line.startsWith(":")) continue // keep-alive
        if (line.startsWith("event:")) {
          event = line.slice(6).trim()
          continue
        }
        if (line.startsWith("data:")) {
          data.push(line.slice(5).replace(/^ /, ""))
          continue
        }
        // 裸 JSON 行（没有 SSE 定界的网关）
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
      /* already released */
    }
  }
}

/**
 * 把上游 Response 变成 OpenAI SSE。错误帧在首帧之前 → 直接给错误状态。
 *
 * @param {Response} upstream
 * @param {{ model: string, auth?: any, onError?: (err: { code: number, message: string }) => Response }} opts
 * @returns {Promise<Response>}
 */
export async function chatStream(upstream, opts) {
  const model = String(opts.model ?? "")
  const id = `chatcmpl-wb-${Date.now().toString(36)}`
  const created = Math.floor(Date.now() / 1000)
  const it = sseFrames(upstream.body)

  /** @type {any[]} */
  const buffered = []
  let started = false
  let lastUsage = null

  // —— head gate：读到第一段正文/工具调用，或先碰到错误 ——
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
    buffered.push(frame) // role-only 开场帧：留着，等正文到了再一起吐
  }

  if (!started) {
    // 上游 200 却一个字没有（200 + 空流 / 只发 [DONE]）：按 Go 的空流守卫当失败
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

/**
 * 非流式客户端：把 SSE 聚合成一个 chat.completion。
 * @param {Response} upstream
 * @param {{ model: string, auth?: any, onError?: (err: { code: number, message: string }) => Response }} opts
 * @returns {Promise<Response>}
 */
export async function chatOnce(upstream, opts) {
  const model = String(opts.model ?? "")
  const id = `chatcmpl-wb-${Date.now().toString(36)}`
  const created = Math.floor(Date.now() / 1000)
  /** @type {string[]} */
  const content = []
  /** @type {string[]} */
  const reasoning = []
  /** @type {Map<number, any>} */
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

  /** @type {any} */
  const message = { role: "assistant", content: content.join("") }
  if (reasoning.length) message.reasoning_content = reasoning.join("")
  if (calls.size) {
    message.tool_calls = [...calls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, c]) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.arguments } }))
  }
  /** @type {any} */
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

/** 这一帧里有没有「真正的答案」（内容/思考/工具调用），而不是只有 role。 */
function answers(frame) {
  const delta = frame?.choices?.[0]?.delta
  if (!delta) return false
  if (typeof delta.content === "string" && delta.content.length) return true
  if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length) return true
  if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) return true
  return false
}

/**
 * 单帧规整：补 id/model/created，剥掉上游私货。
 * @returns {{ frame: any, roleSent: boolean, finish: boolean }}
 */
function normalizeFrame(frame, ctx) {
  const choice = frame?.choices?.[0]
  if (!choice) {
    // 有些网关会在正文之前发纯 usage 帧
    return { frame: null, roleSent: false, finish: false }
  }
  const index = Number.isFinite(choice.index) ? Number(choice.index) : 0
  const delta = { ...(choice.delta ?? {}) }
  if (Array.isArray(delta.tool_calls) && !delta.tool_calls.length) delete delta.tool_calls
  if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) ctx.toolSeen?.add(index)
  // intl/IDE 的 end_turn 错译：同一 choice 已发工具调用时 stop 必须是 tool_calls。
  const upstreamFinish = choice.finish_reason ?? null
  const finishReason = upstreamFinish === "stop" && ctx.toolSeen?.has(index) ? "tool_calls" : upstreamFinish
  // 非标准字段原样保留（reasoning_content 是 agent 端要看的）
  const choices = [{ index, delta, finish_reason: finishReason }]
  /** @type {any} */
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
  /** @type {any} */
  const out = {
    prompt_tokens: Number.isFinite(prompt) ? prompt : 0,
    completion_tokens: Number.isFinite(completion) ? completion : 0,
    total_tokens: Number.isFinite(total) ? total : 0,
  }
  const reasoning = Number(usage.completion_tokens_details?.reasoning_tokens ?? usage.reasoning_tokens ?? NaN)
  if (Number.isFinite(reasoning)) out.completion_tokens_details = { reasoning_tokens: reasoning }

  // ── 提示词缓存 ───────────────────────────────────────────────────────────
  // 上游在同一条 usage 里给了四五种拼写（实测 2026-12-18 一次真回包）：
  //   prompt_cache_hit_tokens / prompt_cache_miss_tokens（DeepSeek 系）
  //   cache_read_input_tokens / cache_creation_input_tokens（Anthropic 系）
  //   prompt_cache_write_tokens / cached_tokens
  // 以前这里只搬 prompt/completion/total，于是**命中缓存也显示 0**，
  // magpie 的用量面板就永远看不到缓存。全部归一成 OpenAI 的两个字段：
  //   prompt_tokens_details.cached_tokens     读缓存命中
  //   prompt_tokens_details.cache_write_tokens 本次写入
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
    // 全 0 但字段存在时也要给 0，不能省略（省略等于「上游没说」）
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
  // 上游还给了 miss（= 未命中部分）与 credit（本次计费积分），带上不占位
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
  if (fn.name) cur.name += fn.name // 上游可能把工具名也拆成多个 delta
  if (typeof fn.arguments === "string") cur.arguments += fn.arguments
  calls.set(index, cur)
}