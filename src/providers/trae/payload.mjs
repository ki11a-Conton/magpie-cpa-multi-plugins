// OpenAI Chat Completions body → Trae `llm_utils_chat` body。
//
// 输出是一份**白名单**，不是原 body 加字段（upstream/payload.go:183-234）：
//
//   { messages, function:"solo_work_lite", stream:true, config_name, model,
//     tools?, tool_choice?, temperature/top_p/max_tokens/presence_penalty/
//     frequency_penalty/seed/n?, reasoning_effort?, stop? }
//
// 丢掉的（客户端常用、上游不认）：reasoning_effort 之外的一切 thinking 类字段、
// stream_options、response_format、user、metadata、agent 字段（后者会 4023
// "model is unknown"）。max_tokens 缺省补 1e6 —— 上游默认把输出截在 128k。
//
// 依据：upstream/payload.go:21-356。

import { DEFAULT_MODEL, functionFor, sanitizeModelName } from "./context.mjs"
import { sanitizeMessages } from "./blocklist.mjs"

/**
 * @param {unknown} body
 * @param {{ variant: string, resolvedModel?: string }} opts
 * @returns {{ body: string|Uint8Array|undefined, changed: boolean, json: any, model: string }}
 */
export function prepareBody(body, opts) {
  const variant = opts.variant
  if (typeof body !== "string" && !(body instanceof Uint8Array)) {
    return { body, changed: false, json: undefined, model: "" }
  }
  const isBytes = body instanceof Uint8Array
  const text = isBytes ? Buffer.from(body).toString("utf8") : body
  /** @type {any} */
  let obj
  try {
    obj = JSON.parse(text)
  } catch {
    return { body, changed: false, json: undefined, model: "" }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { body, changed: false, json: undefined, model: "" }
  }

  // ①.5 开场句脱敏（blocklist.go）：只替换 DSH 指纹句，其余不动。
  sanitizeMessages(obj.messages)

  // ① messages：content 字符串 → [{type:"text",text}]；developer → system；
  //    assistant 的 tool_calls.function → function_call（上游 struct 用这个名字）
  if (Array.isArray(obj.messages)) {
    for (const m of obj.messages) {
      if (!m || typeof m !== "object") continue
      if (String(m.role ?? "") === "developer") m.role = "system"

      if (String(m.role ?? "") === "assistant" && Array.isArray(m.tool_calls)) {
        /** @type {any[]} */
        const kept = []
        for (const tc of m.tool_calls) {
          if (!tc || typeof tc !== "object") continue
          if (tc.function && typeof tc.function === "object") {
            tc.function_call = tc.function
            delete tc.function
          }
          const name = String(tc.function_call?.name ?? "").trim()
          if (!name) continue // 上游 FunctionCall.Name 必填
          kept.push(tc)
        }
        if (!kept.length) {
          delete m.tool_calls
          // 清空后没有正文的 assistant 占位整条丢掉（上游对空 assistant 会空流/报错）
          if (m.content === undefined || m.content === null) m.__drop = true
        } else {
          m.tool_calls = kept
        }
      }

      if (m.content === undefined || m.content === null) continue
      if (typeof m.content === "string") {
        m.content = [{ type: "text", text: m.content }]
      }
      // 已是数组 → 透传（多模态未实测，保守）
    }
  }

  // ② 孤儿 tool 结果剔除：tool_call_id 不在任何 assistant tool_calls 里的整条删除
  if (Array.isArray(obj.messages)) {
    /** @type {Set<string>} */
    const known = new Set()
    for (const m of obj.messages) {
      if (!m || typeof m !== "object") continue
      if (String(m.role ?? "") !== "assistant") continue
      if (!Array.isArray(m.tool_calls)) continue
      for (const tc of m.tool_calls) {
        const id = String(tc?.id ?? "")
        if (id) known.add(id)
      }
    }
    /** @type {any[]} */
    const kept = []
    for (const m of obj.messages) {
      if (!m || typeof m !== "object") continue
      if (m.__drop) continue
      delete m.__drop
      if (String(m.role ?? "") === "tool") {
        const id = String(m.tool_call_id ?? "")
        if (!known.has(id)) continue
      }
      kept.push(m)
    }
    obj.messages = kept
  }

  // ③ 模型名：宿主解析过的优先，然后剥命名空间后缀
  let model = String(obj.model ?? "")
  const resolved = String(opts.resolvedModel ?? "").trim()
  if (resolved) model = resolved
  model = sanitizeModelName(model, variant)
  if (!model) model = DEFAULT_MODEL

  normalizeToolChoice(obj)
  normalizeTools(obj)

  /** @type {Record<string, any>} */
  const out = {}
  if (obj.messages !== undefined) out.messages = obj.messages
  out.function = functionFor(variant)
  out.stream = true
  out.config_name = model
  out.model = model
  if (obj.tools !== undefined) out.tools = obj.tools
  if (obj.tool_choice !== undefined) out.tool_choice = obj.tool_choice
  for (const k of ["temperature", "top_p", "max_tokens", "presence_penalty", "frequency_penalty", "seed", "n"]) {
    if (typeof obj[k] === "number") out[k] = obj[k]
  }
  if (out.max_tokens === undefined) out.max_tokens = 1_000_000
  const effort = String(obj.reasoning_effort ?? "")
    .trim()
    .toLowerCase()
  if (effort && effort !== "auto" && effort !== "none" && effort !== "off") out.reasoning_effort = obj.reasoning_effort
  if (typeof obj.stop === "string") out.stop = obj.stop
  else if (Array.isArray(obj.stop)) out.stop = obj.stop

  const next = JSON.stringify(out)
  return { body: isBytes ? Buffer.from(next, "utf8") : next, changed: true, json: out, model }
}

/**
 * tool_choice 归一成上游要的字符串形态。
 * - "none" / {type:"none"} → 删 tool_choice + 删 tools
 * - {type:"auto"|"required"} → 字符串
 * - {type:"function",function:{name}} → 该 name
 * upstream/payload.go:274-317。
 */
export function normalizeToolChoice(obj) {
  if (!("tool_choice" in obj)) return
  const suppress = () => {
    delete obj.tools
    delete obj.functions
  }
  const tc = obj.tool_choice
  if (typeof tc === "string") {
    if (tc.trim().toLowerCase() === "none") {
      delete obj.tool_choice
      suppress()
    }
    return
  }
  if (tc && typeof tc === "object" && !Array.isArray(tc)) {
    const type = String(tc.type ?? "").trim().toLowerCase()
    if (type === "none") {
      delete obj.tool_choice
      suppress()
    } else if (type === "auto" || type === "required") {
      obj.tool_choice = type
    } else if (type === "function") {
      const name = String(tc.function?.name ?? tc.name ?? "").trim()
      obj.tool_choice = name || "auto"
    } else {
      delete obj.tool_choice
    }
    return
  }
  delete obj.tool_choice
}

/**
 * tools 归一：上游的 `function.parameters` 是 **string**，必须把对象序列化过去；
 * 缺 function 的条目剔除。upstream/payload.go:323-356。
 */
export function normalizeTools(obj) {
  const raw = obj.tools
  if (!Array.isArray(raw) || !raw.length) return
  /** @type {any[]} */
  const out = []
  for (const item of raw) {
    if (!item || typeof item !== "object") continue
    if (!item.function || typeof item.function !== "object") continue
    const params = item.function.parameters
    if (params && typeof params === "object" && !Array.isArray(params)) {
      item.function.parameters = JSON.stringify(params)
    }
    out.push(item)
  }
  if (!out.length) {
    delete obj.tools
    return
  }
  obj.tools = out
}