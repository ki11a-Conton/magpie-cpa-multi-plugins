// Intl 聊天通道：Web SOLO remote（`chat_sessions` + `events`）。
//
// 与 CN 完全不同的协议（upstream/client.go 那套 llm_utils_chat 在 Intl 上根本不存在）：
//
//   1. POST /chat_sessions
//      body {mode, environment_id:"default", initial_message:{query, model_name,
//            agent_type:"solo_agent_remote", model_selection_strategy, common_params},
//            env:"remote", auto_create_project:false, origin:"web"}
//      → data.{chat_session_id, message_id}
//   2. GET  /chat_sessions/{id}/events?reply_to_message_id={messageID}   （SSE）
//
// 事件：`plan_item`（累积的 thought，按 item id 分片）、`token_usage`、`done`、`error`。
// plan_item 的 thought 是**累积**的，必须按 item id 记全长、只吐新增的那一段
// （intlupstream/client.go:369-404）—— 直接当增量吐会重复整段思考。
//
// 依据：intlupstream/client.go:28-568。

import { openAIChunk, sseResponse } from "../../core/sse.mjs"
import { jsonResponse } from "../../core/errors.mjs"
import { frameResponse } from "./errors.mjs"
import { INTL, sanitizeModelName } from "./context.mjs"
import { intlHeaders } from "./headers.mjs"
import { truncate } from "./util.mjs"
import { carryCacheUsage } from "./cache-usage.mjs"

const STREAM_TIMEOUT_MS = 5 * 60_000

/** 模型名 → (mode, strategy, model_name)（intlupstream/client.go:160-178）。 */
export function resolveMode(model) {
  const m = String(model ?? "").trim().toLowerCase()
  if (m === "work" || m === "auto-work" || m === "solo-work") return { mode: "work", strategy: "auto", modelName: "" }
  if (m === "" || m === "auto") return { mode: "code", strategy: "auto", modelName: "" }
  return { mode: "code", strategy: "manual", modelName: String(model ?? "").trim().replace(/-intl$/, "") }
}

/** OpenAI messages → Trae 的 query 串（一个 JSON 数组，里面是文本块）。 */
export function flattenQuery(messages) {
  /** @type {string[]} */
  const parts = []
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || typeof m !== "object") continue
    const role = String(m.role ?? "")
    let content = ""
    if (typeof m.content === "string") content = m.content
    else if (Array.isArray(m.content)) {
      content = m.content
        .map((p) => (typeof p === "string" ? p : typeof p?.text === "string" ? p.text : ""))
        .join("")
    }
    if (role === "system") parts.push(`[System]\n${content}`)
    else if (role === "assistant") parts.push(`[Assistant]\n${content}`)
    else parts.push(content)
  }
  return JSON.stringify([{ type: "text", data: { content: parts.join("\n\n") } }])
}

/** common_params（intlupstream/client.go:180-202）。 */
export function commonParams(auth, mode) {
  const meta = auth?.metadata ?? {}
  return JSON.stringify({
    language: "en-us",
    app_language: "en",
    quality: "stable",
    app_version: "1.0.0.1229",
    web_id: String(meta.webId ?? ""),
    user_identity: String(meta.userIdentity ?? "Free"),
    is_freshman: "0",
    biz_user_id: String(meta.bizUserId ?? ""),
    user_unique_id: String(meta.userUniqueId ?? ""),
    scope: String(meta.scope ?? "marscode-us"),
    tenant: String(meta.tenant ?? "marscode"),
    region: String(meta.region ?? "US-East"),
    aiRegion: String(meta.region ?? "US-East"),
    is_privacy_mode: 0,
    privacy_mode: "off",
    solo_chat_mode: mode,
  })
}

/** 建会话，返回 {sessionId, messageId}。 */
export async function createSession(auth, model, messages) {
  const { mode, strategy, modelName } = resolveMode(model)
  const body = {
    mode,
    environment_id: "default",
    initial_message: {
      chat_session_id: "",
      content: [],
      query: flattenQuery(messages),
      model_name: modelName,
      agent_type: "solo_agent_remote",
      model_selection_strategy: strategy,
      common_params: commonParams(auth, mode),
    },
    env: "remote",
    auto_create_project: false,
    origin: "web",
  }
  const res = await fetch(`${INTL.base}${INTL.epChatSessions}`, {
    method: "POST",
    headers: intlHeaders(auth),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  })
  const text = await res.text()
  if (res.status >= 400) throw Object.assign(new Error(`create_session HTTP ${res.status}: ${truncate(text, 160)}`), { status: res.status })
  /** @type {any} */
  let json
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error(`create_session 返回的不是 JSON：${truncate(text, 160)}`)
  }
  const code = Number(json?.code ?? 0)
  if (code !== 0) throw Object.assign(new Error(`create_session code=${code}: ${truncate(text, 160)}`), { code })
  const sessionId = String(json?.data?.chat_session_id ?? "")
  const messageId = String(json?.data?.message_id ?? "")
  if (!sessionId) throw new Error("create_session 没有返回 chat_session_id")
  return { sessionId, messageId }
}

/** 逐条读 events SSE。 */
export async function* intlEvents(auth, sessionId, messageId) {
  const url = `${INTL.base}/chat_sessions/${encodeURIComponent(sessionId)}/events?reply_to_message_id=${encodeURIComponent(messageId)}`
  const res = await fetch(url, { method: "GET", headers: intlHeaders(auth), signal: AbortSignal.timeout(STREAM_TIMEOUT_MS) })
  if (!res.ok) {
    const text = await res.text()
    throw Object.assign(new Error(`events HTTP ${res.status}: ${truncate(text, 160)}`), { status: res.status })
  }
  if (!res.body) return
  const reader = res.body.getReader()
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
          if (event || data.length) yield { event, data: data.join("\n") }
          event = ""
          data = []
          continue
        }
        if (line.startsWith(":")) continue
        if (line.startsWith("event:")) {
          event = line.slice(6).trim()
          continue
        }
        if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""))
      }
    }
    if (event || data.length) yield { event, data: data.join("\n") }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      /* already released */
    }
  }
}

/**
 * plan_item 里累积的 thought → 新增片段。
 * 上游对同一个 item id 每次发的是**当前全长**，这里只吐增长的部分。
 */
export function thoughtTracker() {
  /** @type {string[]} */
  const order = []
  /** @type {Map<string, string>} */
  const seen = new Map()
  let sent = 0
  return function take(data) {
    const id = String(data?.id ?? "")
    if (!id) return ""
    if (!seen.has(id)) order.push(id)
    const thought = String(data?.thought ?? "")
    if (thought.length >= (seen.get(id) ?? "").length) seen.set(id, thought)
    const full = order.map((k) => seen.get(k) ?? "").join("")
    if (full.length <= sent) return ""
    const piece = full.slice(sent)
    sent = full.length
    return piece
  }
}

function usageOf(data) {
  if (!data || typeof data !== "object") return undefined
  const prompt = Number(data.prompt_tokens ?? 0)
  const completion = Number(data.completion_tokens ?? 0)
  const total = Number(data.total_tokens ?? prompt + completion)
  return carryCacheUsage({ prompt_tokens: prompt, completion_tokens: completion, total_tokens: total }, data)
}

/** 一个事件 → 统一形状（流式与聚合共用）。 */
function classifyIntlEvent(name, raw) {
  if (name === "error") return { kind: "error", code: Number(raw?.code ?? 0), message: String(raw?.message ?? raw?.msg ?? "") }
  if (name === "token_usage") return { kind: "usage", usage: usageOf(raw) }
  if (name === "done") return { kind: "done", finish: String(raw?.finish_reason ?? "stop") }
  if (name === "plan_item") return { kind: "thought", id: raw?.id, thought: String(raw?.thought ?? "") }
  return { kind: "other" }
}

/** Intl 流式。 */
export async function intlStream(auth, model, messages) {
  const id = `chatcmpl-trae-${Date.now().toString(36)}`
  const created = Math.floor(Date.now() / 1000)
  let session
  try {
    session = await createSession(auth, model, messages)
  } catch (err) {
    return jsonResponse(
      { error: { type: "upstream_error", code: "create_session_failed", message: truncate(err?.message ?? err, 240) } },
      err?.status === 401 ? 401 : 503,
    )
  }
  return sseResponse(eventsToFrames(auth, session, { id, created, model }), {
    headers: { "x-magpie-provider": "cpa-trae" },
  })
}

async function* eventsToFrames(auth, session, ctx) {
  const take = thoughtTracker()
  /** @type {any} */
  let usage = null
  let finish = "stop"
  yield openAIChunk({ id: ctx.id, model: ctx.model, created: ctx.created, delta: { role: "assistant" } })
  try {
    for await (const { event, data } of intlEvents(auth, session.sessionId, session.messageId)) {
      /** @type {any} */
      let raw
      try {
        raw = JSON.parse(data)
      } catch {
        continue
      }
      const ev = classifyIntlEvent(event, raw)
      if (ev.kind === "error") {
        yield { error: { message: ev.message || "上游流内错误", code: ev.code, type: "api_error" } }
        return
      }
      if (ev.kind === "usage") {
        usage = ev.usage
        continue
      }
      if (ev.kind === "done") {
        finish = ev.finish || "stop"
        break
      }
      if (ev.kind === "thought") {
        const piece = take({ id: ev.id, thought: ev.thought })
        if (piece) yield openAIChunk({ id: ctx.id, model: ctx.model, created: ctx.created, delta: { content: piece } })
      }
    }
  } catch (err) {
    yield { error: { message: truncate(err?.message ?? err, 240), type: "upstream_stream_error" } }
    return
  }
  yield openAIChunk({ id: ctx.id, model: ctx.model, created: ctx.created, delta: {}, finish_reason: finish })
  if (usage) yield { ...openAIChunk({ id: ctx.id, model: ctx.model, created: ctx.created, delta: {} }), choices: [], usage }
}

/** Intl 非流式：把整条流收成一个 chat.completion。 */
export async function intlOnce(auth, model, messages) {
  let session
  try {
    session = await createSession(auth, model, messages)
  } catch (err) {
    return jsonResponse(
      { error: { type: "upstream_error", code: "create_session_failed", message: truncate(err?.message ?? err, 240) } },
      err?.status === 401 ? 401 : 503,
    )
  }
  const take = thoughtTracker()
  /** @type {string[]} */
  const chunks = []
  /** @type {any} */
  let usage = null
  let finish = "stop"
  for await (const { event, data } of intlEvents(auth, session.sessionId, session.messageId)) {
    /** @type {any} */
    let raw
    try {
      raw = JSON.parse(data)
    } catch {
      continue
    }
    const ev = classifyIntlEvent(event, raw)
    if (ev.kind === "error") return frameResponse({ code: ev.code, message: ev.message })
    if (ev.kind === "usage") {
      usage = ev.usage
      continue
    }
    if (ev.kind === "done") {
      finish = ev.finish || "stop"
      break
    }
    if (ev.kind === "thought") {
      const piece = take({ id: ev.id, thought: ev.thought })
      if (piece) chunks.push(piece)
    }
  }
  /** @type {any} */
  const out = {
    id: `chatcmpl-trae-${Date.now().toString(36)}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: "assistant", content: chunks.join("") }, finish_reason: finish }],
  }
  if (usage) out.usage = usage
  return jsonResponse(out, 200)
}

/** 诊断：把上游 body 里可能的错误码提出来。 */
export function intlErrorHint(text) {
  return truncate(text, 160)
}

export { sanitizeModelName }