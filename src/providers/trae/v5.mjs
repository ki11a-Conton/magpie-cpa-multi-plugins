// Trae CN/SOLO v5 chat adapter — independent migration of the original chat
// path's transport from v3 llm_utils_chat to /api/agent/v5/generate.
//
// Why: since 2026-12-26 Trae CN answers 403 {"code":4011,"access_rejected
// [U002]"} to non-first-party llm_utils_chat (magpie-community/plugins#2998,
// re-verified with real accounts 2026-12-31 in this workspace). Trae CN's own
// IDE (3.4.44) chats on api/agent/v5/generate with an AES-256-GCM sealed body.
// This module speaks v5 on the wire and re-emits the old v3 SOLO SSE
// vocabulary (event:output / token_usage / done / error), so solosse.mjs,
// errors.mjs, response-cache.mjs and the loader keep working unchanged — no
// second SSE parser, no second OpenAI conversion, no second context manager.
//
// Protocol facts re-verified live on 2026-12-31 (scripts/probe-v5-functional.mjs,
// scripts/probe-v5-plugin-path.mjs):
//   - seal: BASE_KEY (32 B), first 8 bytes XOR an 8-byte salt sent hex as
//     x-request-pin; AES-256-GCM; 12-byte nonce; AAD = x-requested-at (unix
//     seconds, ascii); body = base64(nonce || ciphertext || tag). Proof the
//     gateway decrypts: x-requested-at mismatched to the AAD → 400
//     {"error":"crypto decrypt failed"}.
//   - responses are plaintext text/event-stream (no response decryption).
//   - header bisection: removing x-harness (or most other client headers) →
//     400 {"code":4001,"invalid request"}; identity headers are checked before
//     seal/decrypt (missing → 401 {"code":1001}). Version 3.4.44 / 20261222.
//   - agent.function: `solo_work_lite` (the original v3 path's function) is
//     accepted by v5/generate AND exposes declared tools natively —
//     metadata.allowed_tool_names lists them, tool_call_delta carries the
//     client's real tool name. `chat_v3` only works for plain text: with it
//     allowed_tool_names is [] and the model can only write DSML text.
//     `solo_agent` / `solo_agent_lite` are still 403 4011.
//   - declared tools ride run_context.capabilities as the "client" MCP server:
//     available_tool_list = names, mcp_tool_names = {client:[names]},
//     mcp_tools = [{server_name:"client", defer_loading_server_name:"client",
//     tools:[{name, description, input_schema}]}] (input_schema is a JSON
//     string). Without mcp_tool_names the gateway exposes nothing.
//   - v5 stream vocabulary observed on live streams: context_config,
//     tool_schema_snapshot, history, metadata, context_usage, timing_cost,
//     reasoning_delta, output_text_delta, token_usage, reasoning_done,
//     output_text_done, request_completion, error.
//   - tool_call_delta: {tool_call_id, tool_name, arguments_delta, index,
//     execution_target:"harness"}; finish_reason "tool_calls".
//   - POST /api/agent/v5/stop {"context_id":…,"action":"cancel"}, sealed the
//     same way → 200 {"code":0,"message":"success"}. Effectiveness verified
//     live 2026-12-31 (8/8 trials, both api hosts): a running turn ends
//     within ~2 s with request_completion{status:"interrupted"} and no
//     token_usage. "cancel" is the only valid action (stop/abort → 400 4001);
//     an unknown context_id → 409 5100010; stopping a finished context also
//     returns 200 — so the 200 alone proves nothing, the stream's
//     "interrupted" is the confirmation.
//   - live content verified with the pno SOLO account: nonce echo, 17*23=391
//     reasoning, multi-turn memory ("紫色香蕉"), native tool call get_weather,
//     tool-result follow-up via the flattened transcript, kimi-k2.6/glm-5.3,
//     and unknown model → HTTP 400 {"code":4023,"model config not found …"}.
//
// Design choices (deliberately different from PR #2's v5 code — nothing
// copied, no vendored bridge files):
//   - the adapter is a transport: it does NOT run a ToolSearch→DeferExecuteTool
//     agent loop — `solo_work_lite` exposes declared tools natively;
//   - context continuation stays client-driven exactly like the original v3
//     path: every magpie turn re-sends the whole transcript, which is flattened
//     into one v5 user message; v5's context_id is used only to stop a
//     cancelled turn;
//   - a stall guard (no real progress for 120 s → error) ends a turn that
//     only sends bookkeeping/progress chatter (override CPA_TRAE_V5_STALL_MS).

import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto"
import { jsonResponse } from "../../core/errors.mjs"
import { CN } from "./context.mjs"

export const V5_PATH = "/api/agent/v5/generate"
export const V5_STOP_PATH = "/api/agent/v5/stop"
// v5 belongs to the 3.4.44 client build; the v3 chat path shipped 3.4.38
// (CN.ideVersion), so these are v5-only constants.
export const V5_CLIENT = Object.freeze({ version: "3.4.44", code: "20261222" })
// The original v3 path's functionFor() returns this too — same function name,
// new transport (and the only function that was verified to accept tools).
export const V5_FUNCTION = "solo_work_lite"

const BASE_KEY = Buffer.from("6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955", "hex")

// Reasoning-effort names → v5 options.reasoning_effort_level.
// The original v3 payload only sent reasoning_effort when it was set and not
// auto/none/off (payload.mjs); unset/auto/none/off therefore mean "no explicit
// effort — use the model default". Keep that: return null so buildV5Body
// omits options.reasoning_effort_level instead of forcing "high". Unknown
// values are also omitted (same as qoder's normalizeReasoningEffort: an
// invalid effort is not injected).
const REASONING_LEVELS = {
  minimal: "light", low: "light", light: "light",
  medium: "high", high: "high",
  xhigh: "extra_high", max: "extra_high", extra_high: "extra_high", "extra-high": "extra_high",
}
const NO_EFFORT = new Set(["", "auto", "none", "off", "default"])
export function reasoningLevelOf(effort) {
  const key = String(effort ?? "").trim().toLowerCase()
  if (NO_EFFORT.has(key)) return null
  return REASONING_LEVELS[key] ?? null
}

// A stream that sends nothing real for this long is a stuck turn. Override
// with CPA_TRAE_V5_STALL_MS.
const STALL_MS = (() => {
  const n = Number(process.env.CPA_TRAE_V5_STALL_MS)
  return Number.isFinite(n) && n > 0 ? n : 120_000
})()
const PROGRESS_EVENTS = new Set([
  "output_text_delta", "reasoning_delta", "tool_call_delta", "request_completion", "error", "token_usage",
])

// ── seal ────────────────────────────────────────────────────────────────────
export function sealV5(plaintext, { salt = randomBytes(8), nonce = randomBytes(12), at = Math.floor(Date.now() / 1000) } = {}) {
  const key = Buffer.from(BASE_KEY)
  for (let i = 0; i < 8; i++) key[i] ^= salt[i]
  const c = createCipheriv("aes-256-gcm", key, nonce)
  c.setAAD(Buffer.from(String(at), "ascii"))
  const ct = Buffer.concat([c.update(Buffer.from(plaintext, "utf8")), c.final()])
  return {
    body: Buffer.concat([nonce, ct, c.getAuthTag()]).toString("base64"),
    pin: Buffer.from(salt).toString("hex"),
    at: String(at),
    atMs: String(Date.now()),
  }
}

// unsealV5 inverts sealV5 (body + its x-request-pin + x-requested-at). For
// tests/diagnostics only — upstream responses are plaintext.
export function unsealV5(bodyB64, pinHex, at) {
  const raw = Buffer.from(bodyB64, "base64")
  const nonce = raw.subarray(0, 12)
  const tag = raw.subarray(raw.length - 16)
  const ct = raw.subarray(12, raw.length - 16)
  const key = Buffer.from(BASE_KEY)
  const salt = Buffer.from(pinHex, "hex")
  for (let i = 0; i < 8; i++) key[i] ^= salt[i]
  const d = createDecipheriv("aes-256-gcm", key, nonce)
  d.setAAD(Buffer.from(String(at), "ascii"))
  d.setAuthTag(tag)
  return Buffer.concat([d.update(ct), d.final()]).toString("utf8")
}

// ── headers ─────────────────────────────────────────────────────────────────
export function v5Host() {
  const env = String(process.env.CPA_TRAE_V5_HOST ?? "").trim().replace(/\/+$/, "")
  return env || CN.agentHost
}

export function v5Headers(auth, device, sealed) {
  const meta = auth?.metadata ?? {}
  const token = String(auth?.access ?? auth?.key ?? "")
  const { version, code } = V5_CLIENT
  const trace = randomBytes(16).toString("hex")
  const span = randomBytes(8).toString("hex")
  const deviceId = String(device?.deviceId ?? meta.deviceId ?? "")
  const machineId = String(device?.machineId ?? meta.machineId ?? "")

  const h = {
    "content-type": "application/json",
    accept: "*/*",
    "user-agent": "TraeClient/TTNet",
    authorization: `Cloud-IDE-JWT ${token}`,
    "x-ide-token": token,
    "app-version": version,
    "package-type": "stable_cn",
    "x-app-id": CN.appId,
    "x-app-version": version,
    "x-app-version-code": code,
    "x-ide-version": version,
    "x-ide-version-code": code,
    "x-ide-version-type": "stable",
    "x-device-brand": "All Series",
    "x-device-cpu": "Intel",
    "x-device-type": "windows",
    "x-os-version": CN.osVersion,
    "x-user-region": "CN",
    "x-harness": "1",
    "x-bridge-transport": "aha",
    "x-agent-host-type": "0",
    "x-lgw-req-sdk-type": "3",
    "x-trae-exec-review-capability": "exec_review_v1",
    "x-custom-trace-id": trace,
    traceparent: `00-${trace}-${span}-01`,
    "x-flow-traceparent": `04-${trace}-${span}-01`,
    "x-request-id": `req_${randomUUID()}`,
    "x-trae-request-id": `req_${randomBytes(12).toString("hex")}`,
    "x-lscbd-aid": "787976",
    "x-ss-dp": "787976",
    "x-lscbd-platform": "windows",
    "x-ahanet-timeout": "86400",
    "x-tt-trace-id": `00-${trace}${span}-${trace}${span.slice(0, 6)}-01`,
    referer: `${v5Host()}${V5_PATH}`,
  }
  if (deviceId) h["x-device-id"] = deviceId
  if (machineId) h["x-machine-id"] = machineId
  if (sealed) {
    h["x-request-pin"] = sealed.pin
    h["x-requested-at"] = sealed.at
    h["x-requested-at-ms"] = sealed.atMs
  }
  return h
}

// ── body ────────────────────────────────────────────────────────────────────
// v5's flattened user message is text-only in this adapter. OpenAI multimodal
// content parts (image_url / input_audio / file / …) cannot be forwarded as
// text: dropping them silently would hide attachments from the model, so they
// raise V5UnsupportedContentError and v5Send answers an explicit 400 instead.
export class V5UnsupportedContentError extends Error {
  constructor(kinds) {
    const unique = [...new Set(kinds)]
    super(`Trae v5 通道只支持文本内容，不支持：${unique.join("、")}（不会静默丢弃）。请移除这些内容后重试。`)
    this.name = "V5UnsupportedContentError"
    this.code = "unsupported_content"
    this.kinds = unique
  }
}

function classifyPart(part) {
  if (typeof part === "string") return { text: part }
  if (part == null) return { text: "" }
  if (typeof part !== "object") return { text: String(part) }
  const type = String(part.type ?? "").trim().toLowerCase()
  if (type === "text" || type === "input_text") {
    return typeof part.text === "string" ? { text: part.text } : { unsupported: type }
  }
  if (type === "refusal" || type === "output_text") {
    if (typeof part.refusal === "string") return { text: part.refusal }
    if (typeof part.text === "string") return { text: part.text }
    return { unsupported: type }
  }
  if (type === "image_url" || type === "image" || type === "input_image" || part.image_url || part.image_id) {
    return { unsupported: type || "image_url" }
  }
  if (type === "input_audio" || type === "audio" || part.input_audio || part.audio) {
    return { unsupported: type || "input_audio" }
  }
  if (type === "file" || part.file || part.file_id || part.file_data) {
    return { unsupported: type || "file" }
  }
  if (!type && typeof part.text === "string") return { text: part.text }
  return { unsupported: type || "unknown" }
}

export function messageText(content) {
  if (typeof content === "string") return content
  if (content == null) return ""
  if (!Array.isArray(content)) {
    const one = classifyPart(content)
    if (one.unsupported) throw new V5UnsupportedContentError([one.unsupported])
    return one.text
  }
  const texts = []
  const bad = []
  for (const part of content) {
    const r = classifyPart(part)
    if (r.unsupported) bad.push(r.unsupported)
    else if (r.text) texts.push(r.text)
  }
  if (bad.length) throw new V5UnsupportedContentError(bad)
  return texts.join("\n")
}

// flattenTranscript turns the prepared OpenAI messages into one prompt with
// the system part kept apart (the v3 path sent messages whole; v5 takes a
// single user message). assistant tool_calls and tool results are inlined so a
// stateless follow-up still carries the whole turn — magpie replays history,
// same contract as before the migration.
export function flattenTranscript(messages) {
  const system = []
  const lines = []
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || typeof m !== "object") continue
    const role = String(m.role ?? "").toLowerCase()
    if (role === "system" || role === "developer") {
      const t = messageText(m.content).trim()
      if (t) system.push(t)
      continue
    }
    if (role === "tool") {
      lines.push(`[工具结果 ${String(m.tool_call_id ?? "")}]：${messageText(m.content)}`)
      continue
    }
    const body = messageText(m.content)
    if (role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const calls = m.tool_calls
        .map((tc) => {
          const fn = tc?.function_call ?? tc?.function ?? {}
          return `${fn.name ?? ""}(${fn.arguments ?? ""})`
        })
        .join("、")
      lines.push(`[助手调用了工具：${calls}]\n${body}`.trim())
      continue
    }
    lines.push(`${role === "assistant" ? "助手" : "用户"}: ${body}`)
  }
  return { system: system.join("\n\n"), prompt: lines.join("\n\n") }
}

// declaredTools picks the client's tool schemas out of the prepared body.
export function declaredTools(tools) {
  const out = []
  for (const item of Array.isArray(tools) ? tools : []) {
    const fn = item?.function ?? item
    if (!fn || typeof fn !== "object") continue
    const name = String(fn.name ?? "").trim()
    if (!name) continue
    let schema = fn.parameters
    if (schema && typeof schema === "object") schema = JSON.stringify(schema)
    out.push({
      name,
      label: null,
      full_label: name,
      description: String(fn.description ?? ""),
      input_schema: typeof schema === "string" && schema ? schema : "{}",
    })
  }
  return out
}

export function buildV5Body({ model, messages, tools, effort, toolChoice }) {
  const list = Array.isArray(messages) ? messages : []
  let hasText = false
  for (const m of list) {
    if (!m || typeof m !== "object") continue
    // messageText throws V5UnsupportedContentError on multimodal parts —
    // inspect every message so no image/audio/file part is dropped silently.
    if (messageText(m.content).trim() || (Array.isArray(m.tool_calls) && m.tool_calls.length)) hasText = true
  }
  if (!hasText) return null
  const { system, prompt } = flattenTranscript(list)
  let whole = system ? `${system}\n\n${prompt}` : prompt
  if (!whole.trim()) return null

  // v5 has no per-request tool_choice field. "none" is honored by
  // payload.normalizeToolChoice dropping tools; a forced name becomes a prompt
  // instruction (best effort — documented limitation).
  const choiceRaw = String(toolChoice ?? "").trim()
  const forced = choiceRaw && choiceRaw !== "auto" && choiceRaw !== "none" && choiceRaw !== "required" ? choiceRaw : ""
  if (forced) whole += `\n\n【本轮必须调用工具：${forced}】`
  if (choiceRaw === "required") whole += "\n\n【本轮必须调用一个已声明的工具】"

  const entries = declaredTools(tools)
  const body = {
    run_context: {
      agent: {
        agent_type: V5_FUNCTION,
        agent_id: V5_FUNCTION,
        agent_name: V5_FUNCTION,
        model_name: model,
        config_name: model,
        function: V5_FUNCTION,
        is_custom_model: false,
        provider: "",
        mode_type: 0,
        config_source: 1,
        access_type: 0,
      },
      capabilities: {
        available_tool_list: entries.map((e) => e.name),
        mcp_tool_names: entries.length ? { client: entries.map((e) => e.name) } : {},
        mcp_tools: entries.length
          ? [{ server_name: "client", server_label: null, description: null, defer_loading_server_name: "client", tools: entries }]
          : [],
      },
    },
    history_id_list: [],
    input: { user_message: { messages: [{ type: "text", text_content: whole }] } },
    turn_context: { todo_list: [], explicit_skill_names: [], is_user_retry: false, todo_list_source: "todo" },
  }
  // Only set options.reasoning_effort_level when an explicit effort maps to a
  // v5 level; otherwise omit it (upstream default), preserving v3 semantics.
  // Sampling fields (temperature/top_p/max_tokens/stop/penalties/seed/n) are
  // not part of the v5 wire schema — live probe 2026-12-31: the gateway
  // accepts and ignores them (max_tokens=8 still returned 68 completion
  // tokens; stop=["3"] still returned all lines), so they are not sent here.
  const level = reasoningLevelOf(effort)
  if (level) body.options = { reasoning_effort_level: level }
  body.turn = {
    user_message_id: randomBytes(12).toString("hex"),
    conversation_id: randomUUID().replace(/-/g, ""),
    agent_run_id: `arun_${randomBytes(10).toString("hex")}`,
  }
  return body
}

// ── stream: v5 events → v3 SOLO events ─────────────────────────────────────
function mergeArgs(pieces) {
  const joined = pieces.join("")
  try {
    const v = JSON.parse(joined)
    if (v && typeof v === "object") return joined
  } catch {}
  let out = {}
  for (const p of pieces) {
    let o = p
    if (typeof o === "string") { try { o = JSON.parse(o) } catch { continue } }
    if (!o || typeof o !== "object" || Array.isArray(o)) continue
    for (const [k, v] of Object.entries(o)) {
      if (typeof v === "string" && typeof out[k] === "string" && out[k] && !v.startsWith(out[k])) out[k] += v
      else out[k] = v
    }
  }
  return Object.keys(out).length ? JSON.stringify(out) : joined
}

// v5RoundEvents reads ONE v5/generate answer stream and yields v3-style
// output/token_usage events live. At the end it fills state.outcome:
//   {type:"text", finish}                 the final answer (finish "stop")
//   {type:"calls", calls:[{id,name,args}]} a turn ending in tool calls
//   {type:"error", code, message}
// and ctx.contextId / ctx.historyIds from context_config / history events.
export async function* v5RoundEvents(body, { modelLabel, stallMs, ctx, state }) {
  if (!body) { state.outcome = { type: "error", code: 0, message: "Trae v5 没有响应体" }; return }
  const reader = body.getReader()
  const dec = new TextDecoder("utf-8", { fatal: false })
  let buffer = ""
  let event = ""
  let data = []
  let lastProgress = Date.now()
  const calls = new Map()

  const flush = () => {
    if (!data.length) { event = ""; return null }
    const raw = data.join("\n")
    data = []
    let v = raw
    try { v = JSON.parse(raw) } catch {}
    const name = event || (v && typeof v === "object" ? String(v.event ?? v.type ?? "") : "")
    event = ""
    return { name, data: v && typeof v === "object" ? v : {} }
  }

  const handle = (f) => {
    const { name, data: d } = f
    if (d.parent_agent_run_id) return null // a sub-agent's own stream
    if (PROGRESS_EVENTS.has(name)) lastProgress = Date.now()
    else if (stallMs > 0 && Date.now() - lastProgress > stallMs) {
      state.outcome = { type: "error", code: "V5_STALL", message: "Trae v5 长时间只有占位事件，没有产出" }
      return { event: "error", data: JSON.stringify({ code: "V5_STALL", message: state.outcome.message }) }
    }

    if (name === "context_config") {
      ctx.contextId = String(d.context_id ?? ctx.contextId)
      return null
    }
    if (name === "history") {
      const rep = d.replaces_history_ids ?? d.history?.replaces_history_ids
      if (Array.isArray(rep)) for (const r of rep) {
        const i = ctx.historyIds.indexOf(String(r))
        if (i >= 0) ctx.historyIds.splice(i, 1)
      }
      const hid = d.history?.history_id
      if (hid && !ctx.historyIds.includes(String(hid))) ctx.historyIds.push(String(hid))
      return null
    }
    if (name === "error") {
      state.outcome = { type: "error", code: Number(d.code ?? 0) || d.code || 0, message: String(d.message ?? d.msg ?? d.error ?? "Trae v5 流内错误") }
      return { event: "error", data: JSON.stringify({ code: state.outcome.code, message: state.outcome.message }) }
    }
    if (name === "reasoning_delta") {
      const piece = typeof d.delta === "string" ? d.delta : ""
      return piece ? { event: "output", data: JSON.stringify({ reasoning_content: piece }) } : null
    }
    if (name === "output_text_delta") {
      const piece = typeof d.delta === "string" ? d.delta : ""
      return piece ? { event: "output", data: JSON.stringify({ response: piece }) } : null
    }
    if (name === "tool_call_delta") {
      const id = String(d.tool_call_id ?? d.id ?? calls.size)
      const c = calls.get(id) ?? { id, name: "", pieces: [] }
      if (d.tool_name) c.name = String(d.tool_name)
      if (typeof d.arguments_delta === "string" && d.arguments_delta) c.pieces.push(d.arguments_delta)
      calls.set(id, c)
      return null
    }
    if (name === "token_usage") {
      return { event: "token_usage", data: JSON.stringify(d) }
    }
    if (name === "request_completion") {
      const finish = String(d.finish_reason ?? d.stop_reason ?? "")
      const status = String(d.status ?? "")
      const parsed = [...calls.values()].filter((c) => c.name).map((c) => ({ id: c.id, name: c.name, args: mergeArgs(c.pieces) }))
      if (parsed.length) state.outcome = { type: "calls", calls: parsed, finish }
      // finish=tool_calls with no call_delta parsed (a refusal) is not an answer
      else if (finish === "tool_calls") state.outcome = { type: "calls", calls: [], finish }
      else if (finish || status === "completed") state.outcome = { type: "text", finish: finish || "stop" }
      else state.outcome = { type: "error", code: 0, message: `Trae v5 回合以 status=${status || "?"} 结束，未完成` }
      return null
    }
    return null // other bookkeeping events (metadata / timing_cost / …)
  }

  try {
    for (;;) {
      let step
      const read = reader.read()
      let timer = null
      try {
        step = stallMs > 0
          ? await Promise.race([
              read,
              new Promise((_, reject) => {
                timer = setTimeout(() => { const e = new Error("v5 idle"); e.v5stall = true; reject(e) }, stallMs)
              }),
            ])
          : await read
      } catch (err) {
        if (err?.v5stall) {
          state.outcome = { type: "error", code: "V5_STALL", message: `Trae v5 ${Math.round(stallMs / 1000)}s 无进展（模型 ${modelLabel || "?"}）` }
          yield { event: "error", data: JSON.stringify({ code: state.outcome.code, message: state.outcome.message }) }
          return
        }
        throw err
      } finally {
        if (timer) clearTimeout(timer)
      }
      const { value, done } = step
      if (done) break
      buffer += dec.decode(value, { stream: true })
      let idx
      while ((idx = buffer.indexOf("\n")) >= 0) {
        let line = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 1)
        if (line.endsWith("\r")) line = line.slice(0, -1)
        if (line === "") {
          const f = flush()
          if (!f) continue
          const out = handle(f)
          if (out) yield out
          if (state.outcome) return
          continue
        }
        if (line.startsWith(":")) continue
        if (line.startsWith("event:")) { event = line.slice(6).trim(); continue }
        if (line.startsWith("data:")) { data.push(line.slice(5).replace(/^ /, "")); continue }
      }
    }
    // stream ended: flush a final event that lacked its blank line.
    buffer += dec.decode()
    const tail = buffer.trim()
    if (tail.startsWith("data:")) data.push(tail.slice(5).replace(/^ /, ""))
    else if (tail.startsWith("event:")) event = tail.slice(6).trim()
    const final = flush()
    if (final) {
      const out = handle(final)
      if (out) yield out
    }
    if (!state.outcome) {
      state.outcome = { type: "error", code: 0, message: "Trae v5 的流在回合结束前断开" }
      yield { event: "error", data: JSON.stringify({ code: 0, message: state.outcome.message }) }
    }
  } finally {
    try { reader.cancel().catch(() => {}) } catch {}
    try { reader.releaseLock() } catch {}
  }
}

// v5ToSolo is the single-stream conversion used by diagnostics/tests: one
// round of v5 events → v3 SOLO events + its terminal event.
export async function* v5ToSolo(body, { modelLabel = "", stallMs = STALL_MS, ctx = null } = {}) {
  ctx ??= { contextId: "", historyIds: [] }
  const state = {}
  let yieldedError = false
  for await (const ev of v5RoundEvents(body, { modelLabel, stallMs, ctx, state })) {
    if (ev.event === "error") yieldedError = true
    yield ev
  }
  const outcome = state.outcome ?? { type: "error", code: 0, message: "Trae v5 没有结果" }
  if (outcome.type === "error") {
    if (!yieldedError) yield { event: "error", data: JSON.stringify({ code: outcome.code ?? 0, message: outcome.message ?? "" }) }
    return
  }
  if (outcome.type === "text") {
    yield { event: "done", data: JSON.stringify({ finish_reason: outcome.finish || "stop" }) }
    return
  }
  const tcs = []
  for (const c of outcome.calls ?? []) {
    if (!c.name) continue
    tcs.push({ index: tcs.length, id: c.id || `call_${randomBytes(8).toString("hex")}`, function_call: { name: c.name, arguments: typeof c.args === "string" ? c.args : JSON.stringify(c.args) } })
  }
  if (tcs.length) {
    yield { event: "output", data: JSON.stringify({ tool_calls: tcs }) }
    yield { event: "done", data: JSON.stringify({ finish_reason: "tool_calls" }) }
  } else {
    yield { event: "error", data: JSON.stringify({ code: 0, message: "Trae v5 回合以 tool_calls 结束，但没有可用的工具调用" }) }
  }
}

// v5Turn yields the v3 SOLO events for one client chat turn: the v5 round
// (solo_work_lite exposes declared tools natively) + its terminal event.
export async function* v5Turn(firstRes, opts = {}) {
  yield* v5ToSolo(firstRes?.body, opts)
}

// soloResponse wraps v3-style events into the text/event-stream body shape the
// rest of the plugin already handles (`event:X\ndata:{…}\n\n`, no [DONE]) —
// identical to Trae's own v3 SOLO SSE.
export function soloResponse(events) {
  const enc = new TextEncoder()
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const step = await events.next()
        if (step.done) { controller.close(); return }
        const ev = step.value
        controller.enqueue(enc.encode(`event:${ev.event}\ndata:${ev.data}\n\n`))
      } catch (err) {
        const msg = String(err?.message ?? err).replace(/\n/g, " ")
        try { controller.enqueue(enc.encode(`event:error\ndata:${JSON.stringify({ code: 0, message: msg })}\n\n`)) } catch {}
        try { controller.close() } catch {}
      }
    },
    cancel() {
      try { events.return?.() } catch {}
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform" },
  })
}

// How long to keep listening for context_config after the client aborted
// before context_config arrived (override CPA_TRAE_V5_STOP_WAIT_MS).
const STOP_WAIT_MS = (() => {
  const n = Number(process.env.CPA_TRAE_V5_STOP_WAIT_MS)
  return Number.isFinite(n) && n > 0 ? n : 5000
})()

function abortError() {
  const err = new Error("This operation was aborted")
  err.name = "AbortError"
  return err
}

// watchContextId reads one tee branch only until context_config gives the
// context_id (then cancels itself). It lets v5Send learn the id even when the
// caller aborts before the main stream has consumed context_config, so the
// server-side generation can still be cancelled with /api/agent/v5/stop.
function watchContextId(body, onContext, onEnd) {
  let reader
  try {
    reader = body.getReader()
  } catch {
    onEnd?.()
    return { cancel() {} }
  }
  let stopped = false
  let found = false
  const cancel = () => {
    if (stopped) return
    stopped = true
    try { reader.cancel().catch(() => {}) } catch {}
    try { reader.releaseLock() } catch {}
  }
  ;(async () => {
    const dec = new TextDecoder("utf-8", { fatal: false })
    let buf = ""
    let event = ""
    let data = []
    const flush = () => {
      if (!data.length) { event = ""; return "" }
      const raw = data.join("\n")
      data = []
      const name = event
      event = ""
      if (name !== "context_config") return ""
      try {
        const d = JSON.parse(raw)
        return d && d.context_id != null ? String(d.context_id) : ""
      } catch {
        return ""
      }
    }
    try {
      while (!stopped) {
        const { value, done } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        let idx
        while (!stopped && (idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).replace(/\r$/, "")
          buf = buf.slice(idx + 1)
          if (line === "") {
            const id = flush()
            if (id) { found = true; onContext?.(id); cancel(); return }
            continue
          }
          if (line.startsWith(":")) continue
          if (line.startsWith("event:")) { event = line.slice(6).trim(); continue }
          if (line.startsWith("data:")) { data.push(line.slice(5).replace(/^ /, "")); continue }
        }
      }
      if (!stopped) {
        const tail = buf.replace(/\r$/, "")
        if (tail.startsWith("data:")) data.push(tail.slice(5).replace(/^ /, ""))
        else if (tail.startsWith("event:")) event = tail.slice(6).trim()
        const id = flush()
        if (id) { found = true; onContext?.(id) }
      }
    } catch {
      // aborted / errored stream: nothing more to learn
    } finally {
      if (!found && !stopped) onEnd?.()
      try { reader.releaseLock() } catch {}
    }
  })()
  return { cancel }
}

// v5Send performs one CN/SOLO chat turn over v5/generate. Returns the
// converted v3-style SSE Response on 200, or the raw upstream Response on
// >=400 (so the loader's status mapping applies unchanged).
export async function v5Send(auth, { json, model, device, signal }) {
  let bodyObj
  try {
    bodyObj = buildV5Body({
      model,
      messages: json?.messages,
      tools: json?.tools,
      effort: json?.reasoning_effort,
      toolChoice: json?.tool_choice,
    })
  } catch (err) {
    if (err instanceof V5UnsupportedContentError) {
      return jsonResponse(
        { error: { type: "invalid_request_error", code: err.code, message: err.message } },
        400,
        { "x-cpa-local": "1" },
      )
    }
    throw err
  }
  if (!bodyObj) {
    return jsonResponse(
      { error: { type: "invalid_request_error", code: "empty_prompt", message: "Trae v5：展平后的对话是空的，无法发起请求。" } },
      400,
      { "x-cpa-local": "1" },
    )
  }
  if (signal?.aborted) throw abortError()
  const sealed = sealV5(JSON.stringify(bodyObj))
  // The fetch uses our own controller so a caller abort before context_config
  // does not tear down the stream before we can learn the context_id and tell
  // the server to stop generating.
  const upstream = new AbortController()
  const ctx = { contextId: "", historyIds: [] }
  let aborted = false
  let stopSent = false
  let stopTimer = null
  let watcher = null

  const sendStop = () => {
    if (stopSent || !ctx.contextId) return false
    stopSent = true
    const s = sealV5(JSON.stringify({ context_id: ctx.contextId, action: "cancel" }))
    fetch(`${v5Host()}${V5_STOP_PATH}`, {
      method: "POST",
      headers: v5Headers(auth, device, s),
      body: s.body,
      signal: AbortSignal.timeout(5000),
    })
      .then((r) => r.body?.cancel?.().catch(() => {}))
      .catch(() => {})
    return true
  }
  const abortUpstream = () => {
    try { upstream.abort() } catch {}
  }
  const clearTimer = () => {
    if (stopTimer) { clearTimeout(stopTimer); stopTimer = null }
  }
  const giveUp = () => {
    clearTimer()
    watcher?.cancel?.()
    abortUpstream()
  }
  const finish = () => {
    signal?.removeEventListener?.("abort", onAbort)
    // Aborted before context_config: keep the watcher alive — it is still
    // waiting for the context_id needed to cancel the server-side task.
    if (aborted && !ctx.contextId) return
    giveUp()
  }
  const onAbort = () => {
    aborted = true
    if (sendStop()) { finish(); return }
    if (!stopTimer) {
      stopTimer = setTimeout(giveUp, STOP_WAIT_MS)
      stopTimer.unref?.()
    }
  }

  if (signal) signal.addEventListener("abort", onAbort, { once: true })
  let res
  try {
    res = await fetch(`${v5Host()}${V5_PATH}`, {
      method: "POST",
      headers: v5Headers(auth, device, sealed),
      body: sealed.body,
      signal: upstream.signal,
    })
  } catch (err) {
    signal?.removeEventListener?.("abort", onAbort)
    clearTimer()
    if (signal?.aborted) throw err
    return { __fetchError: err }
  }
  if (res.status >= 400) {
    signal?.removeEventListener?.("abort", onAbort)
    clearTimer()
    return res
  }
  if (!res.body) {
    signal?.removeEventListener?.("abort", onAbort)
    clearTimer()
    return res
  }

  // One branch feeds the event stream; the other only watches for
  // context_config so an early abort can still cancel the server task.
  const [stream, watch] = res.body.tee()
  watcher = watchContextId(
    watch,
    (id) => {
      ctx.contextId = id
      if (aborted) {
        sendStop()
        giveUp()
      }
    },
    () => {
      if (aborted && !ctx.contextId) giveUp()
    },
  )
  if (signal?.aborted) onAbort()

  const turn = v5Turn({ body: stream }, { modelLabel: model, ctx })
  const events = (async function* () {
    try {
      for await (const ev of turn) yield ev
    } finally {
      finish()
    }
  })()
  return soloResponse(events)
}

