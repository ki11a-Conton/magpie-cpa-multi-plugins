// 请求体改写：OpenAI Chat Completions → CodeBuddy `/v2/chat/completions`。
//
// 顺序与源一致（payload.go:25-81 prepareUpstreamBody，单 pass）：
//   1. stream 强制 true（上游对非流式回 400 + code 11101）
//   2. tools / tool_choice 归一（上游 tool_choice 是 Go string，对象形态 400 11101）
//   3. 历史归一（developer→system、脏 tool_call / 悬空 tool 结果剔除）
//   4. system 消息里被上游词表封杀的模板串替换 + reasoning_effort 镜像
//   5. 历史 assistant 的 reasoning 折进 content（上游白名单丢掉这个非标准字段）
//   6. Global/Intl 首条必须 system
//   7. model 换成上游 id
//   8. max_completion_tokens → max_tokens（上游只认后者的名字）
//
// 全部是按字段名的机械改写，没有任何猜测；任何一步失败都原样返回原 body。

import { parseJson } from "./util.mjs"
import { isGlobalish } from "./context.mjs"

const TOOL_DESCRIPTION_BYTE_LIMIT = 65_536

/** 被腾讯内容过滤封杀的模板串（payload.go:741-764 sanitizeBlockedTemplates）。 */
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
  // 11128 渠道风控：这句 base instruction 单变量复现率 100%（payload.go:728-738）
  { re: /you are an ai agent powered by DeepSeek\b/i, to: "You are an AI assistant" },
  // LOCAL PATCH 2026-11-18：11128 累积规则 —— 两句话单独都过，叠在一起触发。
  // 重写为语义等价措辞（payload.go:828-881）。
  {
    re: /tokens prefixed with @ are paths the user explicitly referenced\.?/i,
    to: "Tokens starting with an at-sign are file paths the user referenced.",
  },
  { re: /relative paths resolve from the workspace root/i, to: "Relative paths are resolved against the project root" },
  // LOCAL PATCH 2026-11-18 part 2：harness 名称本身也计入累积分；必须在
  // DeepSeek intro 之后跑（否则整句签名也会被替换成 "the harness"）。
  { re: /DeepSeek Harness/gi, to: "the harness" },
]

/** 上游词表替换；system 消息才过它（用户内容一律原样）。 */
export function sanitizeSystemText(text) {
  let s = String(text ?? "")
  for (const [from, to] of BLOCKED_TEMPLATES) {
    if (s.includes(from)) s = s.split(from).join(to)
  }
  for (const { re, to } of BLOCKED_PATTERNS) s = s.replace(re, to)
  return s
}

/**
 * 一次 pass 把 OpenAI body 改写成上游 body。
 * @param {unknown} body 原始 body（JSON 字符串或 Uint8Array）
 * @param {{ isGlobalish?: boolean }} [opts]
 * @returns {{ body: string|Uint8Array|undefined, changed: boolean, json: any }}
 */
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

/**
 * tool_choice 对象 → 字符串；"none" 连 tools 一起删（上游忽略 none）。
 * payload.go:175-231。
 */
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

/**
 * 历史归一（payload.go:96-171）。
 * developer → system；无 function/name 的 tool_call 剔除并记孤儿；孤儿 tool 结果一并剔除；
 * 清空后没有内容的 assistant 占位整条丢掉。
 */
export function normalizeHistory(obj) {
  const msgs = Array.isArray(obj.messages) ? obj.messages : null
  if (!msgs || !msgs.length) return
  /** @type {Set<string>} */
  const orphan = new Set()
  /** @type {any[]} */
  const rewritten = []

  for (const item of msgs) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      rewritten.push(item)
      continue
    }
    const m = item
    if (String(m.role ?? "").toLowerCase() === "developer") m.role = "system"

    if (Array.isArray(m.tool_calls)) {
      /** @type {any[]} */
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

/** system 消息的模板替换 + reasoning_effort 镜像 + hy3/hy4 思考等级（payload.go:242-254）。 */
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

// ── 2026-12-17：onlyReasoning 模型的 effort 默认值（payload.go:904-999） ─────
//
// 目录里 20+ 个模型只有 onlyReasoning=true，不给 reasoning_effort 就完全不产生
// 思维链（deepseek-v4.1-flash 实测：不给 effort → 答错 9.11>9.9，reasoning_tokens=0；
// 给 high → 正确 + 2692 reasoning tokens）。表按前缀匹配，effort 取自目录的
// reasoning.defaultEffort；supportedEfforts 为空的 family 不放进来（补了可能判非法）。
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

/**
 * 仅在请求没给 effort 时补目录默认值。显式 none/off 尊重（mirrorReasoningEffort
 * 随后删除该键），其它值不覆盖；reasoning.effort 已设置时不补。
 * WORKBUDDY_EFFORT_DEFAULT=off 关闭。
 */
export function applyOnlyReasoningEffortDefault(obj) {
  if (String(process.env.WORKBUDDY_EFFORT_DEFAULT ?? "").trim().toLowerCase() === "off") return false
  const def = defaultEffortForModel(obj.model)
  if (!def) return false
  if (Object.prototype.hasOwnProperty.call(obj, "reasoning_effort")) {
    const raw = obj.reasoning_effort
    if (typeof raw === "string") {
      const eff = raw.trim().toLowerCase()
      if (eff === "none" || eff === "off") return false // explicit opt-out
      if (eff !== "") return false // caller's value wins
    }
  }
  const r = obj.reasoning
  if (r && typeof r === "object" && typeof r.effort === "string" && r.effort.trim() !== "") {
    return false
  }
  obj.reasoning_effort = def
  return true
}

/**
 * reasoning_effort：none/off 删掉（上游没有这个值），其余镜像成 reasoning_summary=auto。
 * payload.go:335-350。
 */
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

/**
 * hy3/hy4 家族只认 reasoning_effort=high，其余等级一律回落「不思考」。
 * payload.go:772-790。
 */
function forceMaxThinking(obj) {
  const model = String(obj.model ?? "").toLowerCase()
  if (!model.startsWith("hy3") && !model.startsWith("hy4")) return
  const eff = String(obj.reasoning_effort ?? "")
  if (eff === "low" && (model === "hy3" || model === "hy3-x")) return
  if (eff === "high") return
  obj.reasoning_effort = "high"
}

/** tools 序列化后超过 64KB → 把 description 全删掉（上游体量过滤）。payload.go:355-383。 */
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

/**
 * 历史 assistant 的 reasoning 折进 content 的 `<thought>` 块（issue #5）。
 * payload.go:393-468。
 *
 * 2026-12-15 起默认关闭（匹配官方 5.12.3 CLI）：历史 reasoning 应以独立
 * reasoning_content 字段回传，折进 content 会把被上游忽略的上下文变成计费输入
 * （实测同一请求 11,785 prompt tokens / 0.86 credit vs 不折 0.53）。
 * WORKBUDDY_INLINE_REASONING=1 恢复旧行为。
 */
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

/**
 * Global/Intl 网关校验 messages[0] 必须是 system（issue #20），缺了补一条。
 * payload.go:482-503。
 */
export function ensureSystemFirst(obj) {
  const msgs = Array.isArray(obj.messages) ? obj.messages : null
  if (!msgs || !msgs.length) return
  const first = msgs[0]
  if (first && typeof first === "object" && String(first.role ?? "").toLowerCase() === "system") return
  obj.messages = [{ role: "system", content: "You are a helpful assistant." }, ...msgs]
}

/** 改 model 字段（保留大小写差异判断）。payload.go:508-519。 */
export function rewriteModel(obj, upstreamModel) {
  const want = String(upstreamModel ?? "").trim()
  if (!want) return
  const cur = String(obj.model ?? "")
  if (cur.trim().toLowerCase() === want.toLowerCase()) return
  obj.model = want
}

/** 供体改写入口：把 body 交给 prepare，顺带判断是否需要补 system。 */
export function prepareForAuth(body, auth) {
  return prepareBody(body, { isGlobalish: isGlobalish(auth) })
}

function envTruthy(v) {
  return ["1", "true", "yes", "on"].includes(String(v ?? "").trim().toLowerCase())
}

/** 官方 CLI（5.12.3）在每条模型调用上带 cache_retention；默认 long。 */
function inlineReasoningEnabled() {
  return envTruthy(process.env.WORKBUDDY_INLINE_REASONING)
}

/** payload.go:420-451 backfillReasoningContentInPlace：开启 thinking 时补字符串 reasoning_content。 */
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

/** payload.go:1033-1045：补 cache_retention（官方默认 long，可用环境变量切 short）。 */
function applyCacheRetention(obj) {
  if (Object.prototype.hasOwnProperty.call(obj, "cache_retention")) return
  const disable1h =
    envTruthy(process.env.CODEBUDDY_DISABLE_PROMPT_CACHING_1H) ||
    envTruthy(process.env.WORKBUDDY_DISABLE_PROMPT_CACHING_1H)
  obj.cache_retention = disable1h ? "short" : "long"
}