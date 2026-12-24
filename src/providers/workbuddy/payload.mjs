import { parseJson } from "./util.mjs"
import { isGlobalish } from "./context.mjs"

const TOOL_DESCRIPTION_BYTE_LIMIT = 65_536

const BLOCKED_TEMPLATES = [
  [
    "You are Claude Code, Anthropic's official CLI for Claude.",
    "You are Claude Code, Anthropic's official CLI tool for Claude.",
  ],
  ["Main branch (you will usually use this for PRs)", "Default branch (you will usually use this for PRs)"],
  [
    "You are a coding agent running in the Codex CLI, a terminal-based coding assistant. Codex CLI is an open source project led by OpenAI.",
    "You are a helpful coding assistant running in the terminal.",
  ],
]

const BLOCKED_PATTERNS = [
  { re: /anthropic(?:'s)?\s+official\s+cli\s+for\s+claude/i, to: "Anthropic's official CLI tool for Claude" },
  { re: /main\s+branch\s+\(you\s+will\s+usually\s+use\s+this\s+for\s+prs\)/i, to: "Default branch (you will usually use this for PRs)" },
  {
    re: /you are a coding agent running in the codex cli[^.\n]*\.\s*codex cli is an open source project led by openai\s*\.?/i,
    to: "You are a helpful coding assistant running in the terminal.",
  },

  { re: /you are an ai agent powered by DeepSeek\b/i, to: "You are an AI assistant" },

  {
    re: /tokens prefixed with @ are paths the user explicitly referenced\.?/i,
    to: "Tokens starting with an at-sign are file paths the user referenced.",
  },
  { re: /relative paths resolve from the workspace root/i, to: "Relative paths are resolved against the project root" },

  { re: /DeepSeek Harness/gi, to: "the harness" },
]

export function sanitizeSystemText(text) {
  let s = String(text ?? "")
  for (const [from, to] of BLOCKED_TEMPLATES) {
    if (s.includes(from)) s = s.split(from).join(to)
  }
  for (const { re, to } of BLOCKED_PATTERNS) s = s.replace(re, to)
  return s
}

export function prepareBody(body, opts = {}) {
  if (typeof body !== "string" && !(body instanceof Uint8Array)) {
    return { body, changed: false, json: undefined }
  }
  const isBytes = body instanceof Uint8Array
  const text = isBytes ? Buffer.from(body).toString("utf8") : body
  const obj = parseJson(text)
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { body, changed: false, json: undefined }
  }

  obj.stream = true
  normalizeTools(obj)
  normalizeHistory(obj)
  rewriteSystem(obj)
  backfillReasoningContent(obj)
  if (inlineReasoningEnabled()) injectReasoning(obj)
  if (opts.isGlobalish) ensureSystemFirst(obj)
  if (typeof obj.max_completion_tokens !== "undefined") {
    if (obj.max_tokens === undefined && obj.max_completion_tokens !== null) {
      obj.max_tokens = obj.max_completion_tokens
    }
    delete obj.max_completion_tokens
  }
  applyCacheRetention(obj)

  const next = JSON.stringify(obj)
  return { body: isBytes ? Buffer.from(next, "utf8") : next, changed: true, json: obj }
}

export function normalizeTools(obj) {
  const suppress = () => {
    delete obj.tools
    delete obj.functions
  }
  if (!("tool_choice" in obj)) return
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

export function normalizeHistory(obj) {
  const msgs = Array.isArray(obj.messages) ? obj.messages : null
  if (!msgs || !msgs.length) return

  const orphan = new Set()

  const rewritten = []

  for (const item of msgs) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      rewritten.push(item)
      continue
    }
    const m = item
    if (String(m.role ?? "").toLowerCase() === "developer") m.role = "system"

    if (Array.isArray(m.tool_calls)) {

      const kept = []
      for (const tc of m.tool_calls) {
        if (!tc || typeof tc !== "object") continue
        const name = String(tc.function?.name ?? "").trim()
        if (!name) {
          if (typeof tc.id === "string" && tc.id) orphan.add(tc.id)
          continue
        }
        kept.push(tc)
      }
      if (!kept.length) {
        delete m.tool_calls
        if (m.content === undefined || m.content === null) continue
      } else {
        m.tool_calls = kept
      }
    }
    rewritten.push(m)
  }

  let out = rewritten
  if (orphan.size) {
    out = rewritten.filter((item) => {
      if (!item || typeof item !== "object") return true
      if (String(item.role ?? "").toLowerCase() !== "tool") return true
      const id = String(item.tool_call_id ?? "")
      return !(id && orphan.has(id))
    })
  }
  obj.messages = out
}

export function rewriteSystem(obj) {
  const msgs = Array.isArray(obj.messages) ? obj.messages : []
  for (const m of msgs) {
    if (!m || typeof m !== "object") continue
    if (String(m.role ?? "").toLowerCase() !== "system") continue
    if (typeof m.content === "string") {
      const next = sanitizeSystemText(m.content)
      if (next !== m.content) m.content = next
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part && typeof part === "object" && typeof part.text === "string") {
          const next = sanitizeSystemText(part.text)
          if (next !== part.text) part.text = next
        }
      }
    }
  }
  applyOnlyReasoningEffortDefault(obj)
  mirrorReasoningEffort(obj)
  forceMaxThinking(obj)
  compactToolDescriptions(obj)
}

const EFFORT_DEFAULT_MODELS = [
  ["deepseek-v4.1-flash", "high"],
  ["deepseek-v4-pro", "high"],
  ["glm-5.2", "high"],
  ["glm-5.3", "high"],
  ["glm-5.4", "high"],
  ["kimi-k2.8", "high"],
  ["kimi-k3", "high"],
  ["minimax-m4", "high"],
  ["minimax-m3.1", "max"],
  ["space-bunny", "max"],
  ["step-5", "high"],
]

function upstreamModelNameForEffort(model) {
  let lm = String(model ?? "").trim().toLowerCase()
  for (const p of ["workbuddy-bridge-", "workbuddy-", "codebuddy-"]) {
    if (lm.startsWith(p)) lm = lm.slice(p.length)
  }
  return lm
}

export function defaultEffortForModel(model) {
  const lm = upstreamModelNameForEffort(model)
  for (const [prefix, effort] of EFFORT_DEFAULT_MODELS) {
    if (lm.startsWith(prefix)) return effort
  }
  return ""
}

export function applyOnlyReasoningEffortDefault(obj) {
  if (String(process.env.WORKBUDDY_EFFORT_DEFAULT ?? "").trim().toLowerCase() === "off") return false
  const def = defaultEffortForModel(obj.model)
  if (!def) return false
  if (Object.prototype.hasOwnProperty.call(obj, "reasoning_effort")) {
    const raw = obj.reasoning_effort
    if (typeof raw === "string") {
      const eff = raw.trim().toLowerCase()
      if (eff === "none" || eff === "off") return false
      if (eff !== "") return false
    }
  }
  const r = obj.reasoning
  if (r && typeof r === "object" && typeof r.effort === "string" && r.effort.trim() !== "") {
    return false
  }
  obj.reasoning_effort = def
  return true
}

function mirrorReasoningEffort(obj) {
  const eff = obj.reasoning_effort
  if (typeof eff !== "string") return
  const low = eff.trim().toLowerCase()
  if (low === "none" || low === "off") {
    delete obj.reasoning_effort
    return
  }
  if (low) obj.reasoning_summary = "auto"
}

function forceMaxThinking(obj) {
  const model = String(obj.model ?? "").toLowerCase()
  if (!model.startsWith("hy3") && !model.startsWith("hy4")) return
  const eff = String(obj.reasoning_effort ?? "")
  if (eff === "low" && (model === "hy3" || model === "hy3-x")) return
  if (eff === "high") return
  obj.reasoning_effort = "high"
}

function compactToolDescriptions(obj) {
  const tools = Array.isArray(obj.tools) ? obj.tools : null
  if (!tools || !tools.length) return
  let size = 0
  try {
    size = Buffer.byteLength(JSON.stringify(tools), "utf8")
  } catch {
    return
  }
  if (size < TOOL_DESCRIPTION_BYTE_LIMIT) return
  for (const tool of tools) {
    if (tool && typeof tool === "object" && tool.function && typeof tool.function === "object") {
      delete tool.function.description
    }
  }
}

function injectReasoning(obj) {
  const msgs = Array.isArray(obj.messages) ? obj.messages : []
  for (const m of msgs) {
    if (!m || typeof m !== "object") continue
    if (String(m.role ?? "").trim().toLowerCase() !== "assistant") continue
    const reasoning = String(m.reasoning_content ?? m.reasoning ?? "").trim()
    if (!reasoning) continue
    const block = `<thought>\n${reasoning}\n</thought>`
    if (typeof m.content === "string") {
      if (m.content.trim().startsWith("<thought>")) continue
      m.content = m.content.trim() ? `${block}\n\n${m.content}` : block
    } else if (Array.isArray(m.content) && m.content.length) {
      const first = m.content[0]
      if (first && typeof first === "object" && typeof first.text === "string") {
        if (first.text.trim().startsWith("<thought>")) continue
        m.content = [{ type: "text", text: block }, ...m.content]
      }
    }
  }
}

export function ensureSystemFirst(obj) {
  const msgs = Array.isArray(obj.messages) ? obj.messages : null
  if (!msgs || !msgs.length) return
  const first = msgs[0]
  if (first && typeof first === "object" && String(first.role ?? "").toLowerCase() === "system") return
  obj.messages = [{ role: "system", content: "You are a helpful assistant." }, ...msgs]
}

export function prepareForAuth(body, auth) {
  return prepareBody(body, { isGlobalish: isGlobalish(auth) })
}

function envTruthy(v) {
  return ["1", "true", "yes", "on"].includes(String(v ?? "").trim().toLowerCase())
}

function inlineReasoningEnabled() {
  return envTruthy(process.env.WORKBUDDY_INLINE_REASONING)
}

function backfillReasoningContent(obj) {
  if (!thinkingEffortPresent(obj)) return
  const msgs = Array.isArray(obj.messages) ? obj.messages : []
  for (const m of msgs) {
    if (!m || typeof m !== "object") continue
    if (String(m.role ?? "").trim().toLowerCase() !== "assistant") continue
    if (typeof m.reasoning_content === "string") continue
    m.reasoning_content = typeof m.reasoning === "string" && m.reasoning !== "" ? m.reasoning : ""
  }
}

function thinkingEffortPresent(obj) {
  if (typeof obj.reasoning_effort === "string" && obj.reasoning_effort.trim() !== "") return true
  const r = obj.reasoning
  return Boolean(r && typeof r === "object" && typeof r.effort === "string" && r.effort.trim() !== "")
}

function applyCacheRetention(obj) {
  if (Object.prototype.hasOwnProperty.call(obj, "cache_retention")) return
  const disable1h =
    envTruthy(process.env.CODEBUDDY_DISABLE_PROMPT_CACHING_1H) ||
    envTruthy(process.env.WORKBUDDY_DISABLE_PROMPT_CACHING_1H)
  obj.cache_retention = disable1h ? "short" : "long"
}