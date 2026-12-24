import { DEFAULT_MODEL, functionFor, sanitizeModelName } from "./context.mjs"
import { sanitizeMessages } from "./blocklist.mjs"

export function prepareBody(body, opts) {
  const variant = opts.variant
  if (typeof body !== "string" && !(body instanceof Uint8Array)) {
    return { body, changed: false, json: undefined, model: "" }
  }
  const isBytes = body instanceof Uint8Array
  const text = isBytes ? Buffer.from(body).toString("utf8") : body

  let obj
  try {
    obj = JSON.parse(text)
  } catch {
    return { body, changed: false, json: undefined, model: "" }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { body, changed: false, json: undefined, model: "" }
  }

  sanitizeMessages(obj.messages)

  if (Array.isArray(obj.messages)) {
    for (const m of obj.messages) {
      if (!m || typeof m !== "object") continue
      if (String(m.role ?? "") === "developer") m.role = "system"

      if (String(m.role ?? "") === "assistant" && Array.isArray(m.tool_calls)) {

        const kept = []
        for (const tc of m.tool_calls) {
          if (!tc || typeof tc !== "object") continue
          if (tc.function && typeof tc.function === "object") {
            tc.function_call = tc.function
            delete tc.function
          }
          const name = String(tc.function_call?.name ?? "").trim()
          if (!name) continue
          kept.push(tc)
        }
        if (!kept.length) {
          delete m.tool_calls

          if (m.content === undefined || m.content === null) m.__drop = true
        } else {
          m.tool_calls = kept
        }
      }

      if (m.content === undefined || m.content === null) continue
      if (typeof m.content === "string") {
        m.content = [{ type: "text", text: m.content }]
      }

    }
  }

  if (Array.isArray(obj.messages)) {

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

  let model = String(obj.model ?? "")
  const resolved = String(opts.resolvedModel ?? "").trim()
  if (resolved) model = resolved
  model = sanitizeModelName(model, variant)
  if (!model) model = DEFAULT_MODEL

  normalizeToolChoice(obj)
  normalizeTools(obj)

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

export function normalizeTools(obj) {
  const raw = obj.tools
  if (!Array.isArray(raw) || !raw.length) return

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