// Start Plan（免费额度包）聊天通道。
//
// 背景（2026-12-18 实测）：Start Plan 的额度不能走 coding-plan 的
// `api.z.ai/api/coding/paas/v4` + project token（会回 1113「no resource package」）。
// 它走的是官方客户端的 **Anthropic Messages 网关**：
//
//   POST {ZAI_API}/{zai}-plan/anthropic/v1/messages
//   Authorization: Bearer {plan JWT}   （不是 project token）
//
// 而且网关做**内容检查**：缺官方 system 三块 / 缺 context_prefix 首轮 /
// 缺 X-Device-Mid 等客户端头，都会回 405 + 3012「Unsupported client」。
// 实现移植自 upstream/cliproxyapi 的 zcode-patched-source
// （anthropic.go / anthropic_sse.go / system_prompt.go，MIT；见 NOTICE.md）。
//
// 本文件负责四件事：
//   1. startPlanEligible —— 查 balance，判断该账号当前是否有生效的 Start Plan 额度覆盖该模型
//   2. buildStartPlanBody —— OpenAI chat body → Anthropic Messages + 官方 system 块 + context prefix
//   3. startPlanHeaders   —— 官方客户端头族（含 plan JWT / X-Device-Mid / trace 头）
//   4. 响应转换 —— Anthropic JSON / SSE → OpenAI chat.completion(.chunk)

import { createHash, randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { arch as osArch, release as osRelease } from "node:os"
import { basename } from "node:path"

import { openAIChunk, sseResponse } from "../../core/sse.mjs"
import {
  ANTHROPIC_VERSION,
  PATH_BILLING_BALANCE,
  ZCODE_API,
  ZCODE_APP_VERSION,
  ZCODE_ORIGIN,
  LLM_SDK_UA_SUFFIX,
  PROVIDER_BIGMODEL,
  providerOf,
} from "./context.mjs"
import { contextIdentityHeaders, identityConfig, llmIdentityHeaders, osCategory, platformArch, withSdkUserAgent } from "./identity.mjs"
import { deviceMidFor } from "./usage.mjs"

const PROMPT = JSON.parse(readFileSync(new URL("./system-prompt.json", import.meta.url), "utf8"))

const START_PLAN_PATH = "/zcode-plan/anthropic/v1/messages"
const DEFAULT_MAX_TOKENS = 4096
const GLM_MIN_THINKING_BUDGET = 1024
const EFFORT_BUDGETS = { low: 8000, high: 16000, max: 32000 }
const CATALOG = {
  "glm-5.4": { maxOutputTokens: 128000, reasoning: true },
  "glm-5.3": { maxOutputTokens: 128000, reasoning: true },
  "glm-5.3-flash": { maxOutputTokens: 128000, reasoning: true },
  "glm-5.2": { maxOutputTokens: 128000, reasoning: true },
}

function sha256(...parts) {
  return createHash("sha256").update(parts.join("\u0000")).digest()
}

/** deterministic UUID 形状（同输入永远同结果）。 */
function stableUUID(...parts) {
  const h = sha256(...parts).toString("hex")
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`
}

function localeOf() {
  try {
    const o = Intl.DateTimeFormat().resolvedOptions()
    return { language: o.locale || "unknown", timezone: o.timeZone || "unknown" }
  } catch {
    return { language: "unknown", timezone: "unknown" }
  }
}

/** 账号的聊天设备 id（与账务/领取同一个稳定派生值）。 */
export function deviceFor(auth) {
  return String(auth?.metadata?.deviceMid ?? "").trim() || deviceMidFor(auth?.metadata?.uid ?? auth?.accountId ?? auth?.uid ?? "")
}

/** 会话 id：同一账号的同一段对话稳定（prompt cache 依赖它）。 */
export function sessionFor(auth) {
  return stableUUID("zcode-session-device", deviceFor(auth))
}

// ── 1. 资格判断（balance 缓存）─────────────────────────────────────────────

const ELIGIBLE_TTL_MS = 60_000
const UNKNOWN_TTL_MS = 5_000
const eligibleCache = new Map()

function num(v) {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

function modelMatches(ent, model) {
  const lower = String(model ?? "").trim().toLowerCase()
  if (!lower) return false
  const caps = Array.isArray(ent?.capabilities) ? ent.capabilities : []
  if (caps.some((c) => String(c).toLowerCase() === `model:${lower}`)) return true
  const show = String(ent?.show_name ?? "").trim().toLowerCase()
  return show === lower || show.replace(/\s+/g, "-") === lower
}

/**
 * 这个账号此刻能不能用 Start Plan 发这个模型？
 *   true      = 有生效的 Start Plan entitlement 覆盖该模型，且未花光
 *   false     = 余额读到了，确定没有可用 Start Plan（走 coding 路径）
 *   undefined = 余额没读到（网络/解析失败）——**不能当作 false 缓存**，
 *               否则一次瞬断就会让该账号 60 秒内全部掉到 coding 路径回 1113/403。
 *               调用方遇到 undefined 时先尝试 Start Plan，失败再回退 coding。
 */
export async function startPlanEligible(auth, model) {
  const jwt = String(auth?.metadata?.jwt ?? "").trim()
  if (!jwt) return false
  const uid = String(auth?.metadata?.uid ?? auth?.accountId ?? auth?.uid ?? "")
  const key = `${uid}|${String(model ?? "").toLowerCase()}`
  const hit = eligibleCache.get(key)
  if (hit && Date.now() - hit.at < (hit.ttl ?? ELIGIBLE_TTL_MS)) return hit.value

  let value = false
  let known = false
  try {
    const url = `${ ZCODE_API }${PATH_BILLING_BALANCE}?${new URLSearchParams({ app_version: identityConfig().appVersion, platform: platformArch() })}`
    const res = await fetch(url, {
      headers: {
        authorization: `Bearer ${jwt}`,
        accept: "application/json",
        ...contextIdentityHeaders(identityConfig(), { deviceMid: deviceFor(auth) }),
      },
      signal: AbortSignal.timeout(12_000),
    })
    if (res.ok) {
      // 只要 HTTP 2xx 就视为「余额请求已到达并得到答复」：即使不是 JSON
      // （例如被代理换成了 HTML）也按「没有可用 Start Plan」处理，走 coding 路径；
      // 只有网络错误 / HTTP 非 2xx 才是 unknown（undefined），先试 Start Plan。
      known = true
      let json = null
      try {
        json = await res.json()
      } catch {
        json = null
      }
      if (json && typeof json === "object") {
        const data = json.data && typeof json.data === "object" ? json.data : {}
        const now = num(data.server_time) || Math.floor(Date.now() / 1000)
        const plans = Array.isArray(data.plans) ? data.plans : []
        const balances = Array.isArray(data.balances) ? data.balances : []
        for (const plan of plans) {
          const status = String(plan?.status ?? "").trim().toLowerCase()
          if (status !== "active" && status !== "pending") continue
          const starts = num(plan?.starts_at)
          const ends = num(plan?.ends_at)
          if (starts > 0 && starts > now) continue
          if (ends > 0 && ends <= now) continue
          const ents = Array.isArray(plan?.entitlements) ? plan.entitlements : []
          for (const ent of ents) {
            if (!modelMatches(ent, model)) continue
            const eff = num(ent?.effective_at) || starts
            if (eff > 0 && eff > now) continue // 还没生效
            if (num(ent?.grant_units) <= 0 && num(ent?.grant) <= 0) continue
            // 若 balances 已给出该 plan 的行，用的是实际剩余
            const row = balances.find((r) =>
              r?.user_plan_id && plan?.user_plan_id
                ? r.user_plan_id === plan.user_plan_id
                : String(r?.plan_id ?? "") === String(plan?.plan_id ?? ""),
            )
            if (row) {
              const total = num(row.total_units)
              const remaining = num(row.remaining_units)
              if (total > 0 && remaining <= 0) continue
            }
            value = true
            break
          }
          if (value) break
        }
      }
    }
  } catch {
    known = false
  }
  if (known) eligibleCache.set(key, { at: Date.now(), value, ttl: ELIGIBLE_TTL_MS })
  else eligibleCache.set(key, { at: Date.now(), value: undefined, ttl: UNKNOWN_TTL_MS })
  return known ? value : undefined
}

export function clearStartPlanCache() {
  eligibleCache.clear()
}

// ── 2. 请求头 ──────────────────────────────────────────────────────────────

function osVersionForHeader() {
  try {
    return String(osRelease() ?? "").trim()
  } catch {
    return ""
  }
}

export function startPlanHeaders(auth, { sessionId, deviceMid, queryId } = {}) {
  const jwt = String(auth?.metadata?.jwt ?? "").trim()
  const locale = localeOf()
  const id = identityConfig({
    sourceTitle: "electron",
    language: locale.language,
    timezone: locale.timezone,
    referer: ZCODE_ORIGIN,
  })
  /** @type {Record<string, string>} */
  const h = llmIdentityHeaders(id)
  withSdkUserAgent(h)
  h["content-type"] = "application/json"
  h["authorization"] = `Bearer ${jwt}`
  h["anthropic-version"] = ANTHROPIC_VERSION
  // 官方 Start Plan 客户端额外头（社区 startHeaders 移植）
  h["X-Title"] = "Z Code@electron"
  h["X-Release-Channel"] = String(h["X-Release-Channel"] ?? "production")
  h["X-Client-Language"] = locale.language
  h["X-Client-Timezone"] = locale.timezone
  h["X-ZCode-Agent"] = "glm"
  h["X-Platform"] = platformArch()
  h["X-Os-Category"] = osCategory()
  const rel = osVersionForHeader()
  if (rel) h["X-Os-Version"] = rel
  const device = String(deviceMid ?? "").trim() || deviceFor(auth)
  if (device) h["X-Device-Mid"] = device
  h["x-request-id"] = randomUUID()
  h["x-zcode-session-type"] = "main"
  h["x-zcode-trace-id"] = randomUUID()
  h["x-zcode-query-source"] = "main_turn"
  if (sessionId) h["x-session-id"] = sessionId
  if (queryId) h["x-query-id"] = queryId
  return h
}

// ── 3. 请求体：OpenAI → Anthropic + Start Plan 官方变换 ─────────────────────

function messageText(m) {
  const c = m?.content
  if (typeof c === "string") return c
  if (!Array.isArray(c)) return ""
  return c
    .map((p) => (typeof p === "string" ? p : p?.type === "text" && typeof p.text === "string" ? p.text : ""))
    .join("")
}

function parseToolArguments(raw) {
  const s = String(raw ?? "").trim()
  if (!s) return {}
  try {
    const v = JSON.parse(s)
    return v && typeof v === "object" && !Array.isArray(v) ? v : {}
  } catch {
    return {}
  }
}

function imageBlock(url) {
  const s = String(url ?? "")
  const m = s.match(/^data:([^;,]+);base64,(.+)$/s)
  if (m) return { type: "image", source: { type: "base64", media_type: m[1], data: m[2] } }
  if (/^https?:\/\//i.test(s)) return { type: "image", source: { type: "url", url: s } }
  return { type: "text", text: s }
}

function contentBlocks(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content.map((p) => {
    if (p?.type === "text") return { type: "text", text: String(p.text ?? "") }
    if (p?.type === "image_url") {
      const url = typeof p.image_url === "string" ? p.image_url : p.image_url?.url
      return url ? imageBlock(url) : { type: "text", text: "" }
    }
    return { type: "text", text: "" }
  })
}

function toolResultContent(m) {
  const c = m?.content
  if (typeof c === "string") return c
  if (!Array.isArray(c)) return ""
  if (c.every((p) => p?.type === "text")) return c.map((p) => String(p.text ?? "")).join("")
  return contentBlocks(c)
}

function translateMessages(messages) {
  const out = []
  let i = 0
  while (i < messages.length) {
    const m = messages[i]
    if (String(m?.role ?? "").toLowerCase() === "tool" && m.tool_call_id) {
      const results = []
      while (i < messages.length && String(messages[i]?.role ?? "").toLowerCase() === "tool" && messages[i].tool_call_id) {
        const t = messages[i]
        results.push({ type: "tool_result", tool_use_id: t.tool_call_id, content: toolResultContent(t) })
        i++
      }
      out.push({ role: "user", content: results })
      continue
    }
    const role = String(m?.role ?? "").toLowerCase()
    if (role === "assistant") {
      const calls = Array.isArray(m.tool_calls) ? m.tool_calls : []
      if (calls.length) {
        const blocks = []
        const text = messageText(m)
        if (text) blocks.push({ type: "text", text })
        for (const tc of calls) {
          const fn = tc?.function ?? {}
          blocks.push({
            type: "tool_use",
            id: String(tc?.id ?? ""),
            name: String(fn.name ?? ""),
            input: parseToolArguments(fn.arguments),
          })
        }
        out.push({ role: "assistant", content: blocks })
      } else {
        const content = contentBlocks(m.content)
        if (!(typeof content === "string" && content.trim() === "") && !(Array.isArray(content) && content.length === 0)) {
          out.push({ role: "assistant", content })
        }
      }
    } else {
      const content = contentBlocks(m.content)
      if (!(typeof content === "string" && content.trim() === "") && !(Array.isArray(content) && content.length === 0)) {
        out.push({ role: "user", content })
      }
    }
    i++
  }
  return out
}

function normalizeEffort(effort) {
  const v = String(effort ?? "").trim().toLowerCase()
  if (v === "low") return "low"
  if (v === "high" || v === "medium") return "high"
  return "max"
}

function isGlmEffortModel(model) {
  const lower = String(model ?? "").trim().toLowerCase()
  return lower.startsWith("glm-5.3") || lower.startsWith("glm-5.4")
}

function applyThinking(body, model, reasoningEffort, thinking) {
  const spec = CATALOG[String(model ?? "").trim().toLowerCase()]
  const explicitDisabled = String(thinking?.type ?? "") === "disabled"
  let tv
  let outputConfig
  if (isGlmEffortModel(model)) {
    if (explicitDisabled) tv = { type: "disabled" }
    else {
      const effort = normalizeEffort(reasoningEffort)
      let budget = EFFORT_BUDGETS[effort]
      if (thinking && (thinking.type === "enabled" || thinking.type === "adaptive")) {
        const b = num(thinking.budget_tokens ?? thinking.budgetTokens)
        if (b > 0) budget = Math.floor(b)
      }
      if (spec && budget > spec.maxOutputTokens - 1) budget = spec.maxOutputTokens - 1
      tv = { type: "enabled", budget_tokens: budget }
      outputConfig = { effort }
    }
  } else {
    if (String(reasoningEffort ?? "").toLowerCase() === "none" && !explicitDisabled) tv = { type: "disabled" }
    else if (thinking && (thinking.type === "enabled" || thinking.type === "adaptive")) tv = { type: "enabled", budget_tokens: num(thinking.budget_tokens) || GLM_MIN_THINKING_BUDGET }
    else if (spec?.reasoning) tv = { type: "enabled", budget_tokens: GLM_MIN_THINKING_BUDGET }
  }
  if (tv && (tv.type === "enabled" || tv.type === "adaptive")) {
    if (!(tv.budget_tokens > 0)) tv.budget_tokens = GLM_MIN_THINKING_BUDGET
    delete body.temperature
    delete body.top_k
    delete body.top_p
    const max = num(body.max_tokens) || DEFAULT_MAX_TOKENS
    body.max_tokens = spec && max + tv.budget_tokens > spec.maxOutputTokens ? spec.maxOutputTokens : max + tv.budget_tokens
  } else if (body.temperature !== undefined && body.top_p !== undefined) {
    delete body.top_p
  }
  body.thinking = tv
  if (outputConfig) body.output_config = outputConfig
}

function stopSequences(stop) {
  if (stop === undefined || stop === null) return []
  if (typeof stop === "string") return stop ? [stop] : []
  if (Array.isArray(stop)) return stop.filter((x) => typeof x === "string" && x)
  return []
}

function toolChoice(raw) {
  if (raw === undefined || raw === null) return undefined
  if (raw === "auto") return { type: "auto" }
  if (raw === "required") return { type: "any" }
  if (raw === "none") return "none"
  if (typeof raw === "object" && raw.type === "function" && raw.function?.name) {
    return { type: "tool", name: raw.function.name }
  }
  return undefined
}

function buildEnvironmentSection(model, provider) {
  const e = PROMPT.environment
  const platform = osCategory()
  const arch = process.arch === "x64" ? "amd64" : process.arch === "ia32" ? "386" : process.arch
  const osVersion = [platform, osVersionForHeader(), arch].filter(Boolean).join(" ")
  const lines = [e.heading, e.invokedLine, ` - ${e.platformLabel}: ${platform}`, ` - ${e.osVersionLabel}: ${osVersion}`]
  if (String(e.untrustedNote ?? "").trim()) lines.push(` - ${e.untrustedNote}`)
  return lines.join("\n")
}

function buildStartPlanSystem(ownText, model, provider, hasSkill) {
  const stable = (PROMPT.stableSections ?? []).join("\n\n")
  const dyn = []
  if (PROMPT.dynamicSections?.beforeEnvironment) dyn.push(PROMPT.dynamicSections.beforeEnvironment)
  if (hasSkill && PROMPT.dynamicSections?.sessionGuidance) dyn.push(PROMPT.dynamicSections.sessionGuidance)
  dyn.push(buildEnvironmentSection(model, provider))
  if (PROMPT.environment?.poweredByLine && model) {
    const p = provider === PROVIDER_BIGMODEL ? "bigmodel-api" : "zai-api"
    dyn.push(PROMPT.environment.poweredByLine.replace("{provider}", p).replace("{model}", model))
  }
  if (PROMPT.dynamicSections?.afterEnvironment) dyn.push(PROMPT.dynamicSections.afterEnvironment)
  if (String(ownText ?? "").trim()) dyn.push(ownText)
  const dynamic = dyn.join("\n\n")
  return [
    { type: "text", text: PROMPT.cliPrefix, cache_control: { type: "ephemeral" } },
    { type: "text", text: stable, cache_control: { type: "ephemeral" } },
    { type: "text", text: "\n\n" + dynamic, cache_control: { type: "ephemeral" } },
  ]
}

/** 递归按键名排序（让等价 JSON 的序列化结果稳定，利于前缀缓存）。 */
function stableObject(value) {
  if (Array.isArray(value)) return value.map(stableObject)
  if (value && typeof value === "object") {
    const out = {}
    for (const k of Object.keys(value).sort()) out[k] = stableObject(value[k])
    return out
  }
  return value
}

function contextPrefixMessage(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0")
  const local = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  const line = String(PROMPT.contextPrefix?.currentDateLine ?? "Today's date is {date}.").replace("{date}", local)
  return {
    role: "user",
    content: [{ type: "text", text: `${PROMPT.systemReminder?.open ?? "<system-reminder>"}${line}${PROMPT.systemReminder?.close ?? "</system-reminder>"}` }],
  }
}

function stripCacheControl(msg) {
  if (Array.isArray(msg?.content)) for (const b of msg.content) if (b && typeof b === "object") delete b.cache_control
}

function markLastBlock(msg) {
  if (typeof msg.content === "string") {
    msg.content = [{ type: "text", text: msg.content, cache_control: { type: "ephemeral" } }]
    return
  }
  if (Array.isArray(msg.content) && msg.content.length) {
    const last = msg.content[msg.content.length - 1]
    if (last && typeof last === "object" && !last.cache_control) last.cache_control = { type: "ephemeral" }
  }
}

/**
 * OpenAI chat body → Start Plan Anthropic body（含官方 system 块与上下文前缀）。
 * @param {any} openaiBody
 * @param {{ model: string, stream?: boolean, provider?: string, deviceMid?: string, sessionId?: string }} opts
 */
export function buildStartPlanBody(openaiBody, opts) {
  const model = String(opts.model ?? openaiBody?.model ?? "").trim()
  const stream = opts.stream === true
  const provider = opts.provider ?? "zai"
  const deviceMid = String(opts.deviceMid ?? "").trim()
  const sessionId = String(opts.sessionId ?? "").trim()

  const rawMessages = Array.isArray(openaiBody?.messages) ? openaiBody.messages : []
  const ownSystem = []
  const nonSystem = []
  for (const m of rawMessages) {
    const role = String(m?.role ?? "").toLowerCase()
    if (role === "system" || role === "developer") {
      const text = messageText(m)
      if (text.trim()) ownSystem.push(text)
      continue
    }
    nonSystem.push(m)
  }
  const messages = translateMessages(nonSystem)
  const spec = CATALOG[model.toLowerCase()]
  let maxTokens = num(openaiBody?.max_tokens)
  if (!(maxTokens > 0)) maxTokens = spec?.maxOutputTokens ?? DEFAULT_MAX_TOKENS

  const body = { model, messages, max_tokens: maxTokens, stream }
  if (openaiBody?.temperature !== undefined && Number.isFinite(Number(openaiBody.temperature))) body.temperature = Number(openaiBody.temperature)
  if (openaiBody?.top_p !== undefined && Number.isFinite(Number(openaiBody.top_p))) body.top_p = Number(openaiBody.top_p)
  const stops = stopSequences(openaiBody?.stop)
  if (stops.length) body.stop_sequences = stops
  applyThinking(body, model, openaiBody?.reasoning_effort ?? openaiBody?.reasoning?.effort, openaiBody?.thinking)

  const tools = Array.isArray(openaiBody?.tools) ? openaiBody.tools : []
  const choice = toolChoice(openaiBody?.tool_choice)
  if (tools.length && choice !== "none") {
    body.tools = tools
      .filter((t) => t?.type === "function" && t?.function?.name)
      .map((t) => ({
        name: String(t.function.name),
        ...(t.function.description ? { description: String(t.function.description) } : {}),
        ...(t.function.parameters && t.function.parameters !== null ? { input_schema: stableObject(t.function.parameters) } : {}),
      }))
      // 工具定义按名字排序：不同 agent 传 tools 的顺序可能不同，但集合相同；
      // Anthropic 缓存按「tools → system → messages」的字节前缀算，排序能让
      // 等价工具集得到相同前缀，避免纯粹的顺序差异打掉缓存。
      .sort((a, b) => a.name.localeCompare(b.name))
  }
  if (choice && choice !== "none") body.tool_choice = choice

  const hasSkill = tools.some((t) => t?.function?.name === "Skill")
  // 调用方 system 折进官方第三块（源 0.1.68 的实测做法）：第三块本身带
  // cache_control，拼进去的内容会一起被缓存；这与源/社区一致，缓存命中最大。
  body.system = buildStartPlanSystem(ownSystem.join("\n\n"), model, provider, hasSkill)
  body.messages = [contextPrefixMessage(), ...messages]
  for (const t of body.tools ?? []) delete t.cache_control
  for (const m of body.messages) stripCacheControl(m)
  for (let i = body.messages.length - 1; i >= 0; i--) {
    if (String(body.messages[i]?.role) === "system") continue
    markLastBlock(body.messages[i])
    break
  }
  body.metadata = { user_id: JSON.stringify({ device_id: deviceMid, account_uuid: "", session_id: sessionId }) }
  return body
}

function queryIdFor(sessionId, count) {
  return stableUUID("zcode-query", sessionId, String(count))
}

function userTurnCount(messages) {
  let n = 0
  for (const m of messages ?? []) {
    if (String(m?.role ?? "").toLowerCase() !== "user") continue
    const c = m.content
    if (typeof c === "string" ? c.trim() : Array.isArray(c) && c.some((x) => x && x.type !== "tool_result")) n++
  }
  return n
}

// ── 4. 响应：Anthropic → OpenAI ─────────────────────────────────────────────

function mapStop(reason) {
  switch (reason) {
    case "end_turn":
    case "stop_sequence":
      return "stop"
    case "max_tokens":
      return "length"
    case "tool_use":
      return "tool_calls"
    default:
      return "stop"
  }
}

function usageToOpenAI(u) {
  const input = num(u?.input_tokens)
  const output = num(u?.output_tokens)
  const read = u?.cache_read_input_tokens !== undefined && u?.cache_read_input_tokens !== null ? num(u.cache_read_input_tokens) : undefined
  const write = u?.cache_creation_input_tokens !== undefined && u?.cache_creation_input_tokens !== null ? num(u.cache_creation_input_tokens) : undefined
  const prompt = input + (read ?? 0) + (write ?? 0)
  const out = { prompt_tokens: prompt, completion_tokens: output, total_tokens: prompt + output }
  if (read !== undefined || write !== undefined) {
    out.prompt_tokens_details = {
      ...(read !== undefined ? { cached_tokens: read } : {}),
      ...(write !== undefined ? { cache_write_tokens: write } : {}),
    }
  }
  return out
}

function anthropicError(json) {
  const e = json?.error
  if (!e) return ""
  return `${e.type ?? "error"}: ${e.message ?? JSON.stringify(e)}`
}

/** 非流式 Anthropic message → OpenAI chat.completion 对象。 */
export function anthropicJsonToOpenAI(json, model) {
  if (!json || typeof json !== "object") throw new Error("Start Plan 返回了非 JSON 响应")
  if (json.error) throw new Error(`Start Plan 错误：${anthropicError(json)}`)
  if (json.type === "error") throw new Error(`Start Plan 错误：${anthropicError(json)}`)
  const content = []
  const reasoning = []
  const toolCalls = []
  for (const block of Array.isArray(json.content) ? json.content : []) {
    if (block?.type === "text" && typeof block.text === "string") content.push(block.text)
    else if (block?.type === "thinking" && typeof block.thinking === "string") reasoning.push(block.thinking)
    else if (block?.type === "tool_use") {
      toolCalls.push({
        id: String(block.id ?? ""),
        type: "function",
        function: { name: String(block.name ?? ""), arguments: JSON.stringify(block.input ?? {}) },
      })
    }
  }
  const text = content.join("")
  const message = { role: "assistant", content: text === "" ? null : text }
  if (reasoning.length) message.reasoning_content = reasoning.join("")
  if (toolCalls.length) message.tool_calls = toolCalls
  return {
    id: String(json.id ?? `chatcmpl-${Date.now().toString(36)}`),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: String(model ?? json.model ?? ""),
    choices: [{ index: 0, message, finish_reason: mapStop(json.stop_reason) }],
    usage: usageToOpenAI(json.usage),
  }
}

async function* parseAnthropicSSE(body, presetReader) {
  const reader = presetReader ?? body?.getReader()
  if (!reader) return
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
          if (event || data.length) yield { event, data: data.join("\n") }
          event = ""
          data = []
          continue
        }
        if (line.startsWith("event:")) {
          event = line.slice(6).trim()
          continue
        }
        if (line.startsWith("data:")) {
          data.push(line.slice(5).replace(/^ /, ""))
          continue
        }
      }
    }
    buffer += decoder.decode()
    if (buffer.startsWith("data:")) data.push(buffer.slice(5).replace(/^ /, ""))
    if (event || data.length) yield { event, data: data.join("\n") }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      /* already released */
    }
  }
}

/** 流式 Anthropic SSE → OpenAI SSE Response。 */
export function anthropicStreamToOpenAI(upstream, model) {
  const state = {
    id: `chatcmpl-${Date.now().toString(36)}`,
    model: String(model ?? ""),
    roleSent: false,
    finishSent: false,
    usage: {},
    toolIndex: 0,
    blockToTool: new Map(),
  }
  const mergeUsage = (u) => {
    if (!u || typeof u !== "object") return
    for (const k of ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]) {
      if (u[k] !== undefined && u[k] !== null) state.usage[k] = num(u[k])
    }
  }
  const chunk = (delta, finish, withUsage) => {
    const c = openAIChunk({ id: state.id, model: state.model, delta, finish_reason: finish })
    if (withUsage) c.usage = usageToOpenAI(state.usage)
    return c
  }

  // 预先拿住 reader，cancel 时直接取消它（body 被 reader 锁住时 body.cancel() 会失败）。
  const upstreamReader = upstream.body?.getReader()
  async function* emit() {
    for await (const ev of parseAnthropicSSE(upstream.body, upstreamReader)) {
      let data
      try {
        data = JSON.parse(ev.data)
      } catch {
        continue
      }
      const kind = String(data?.type || ev.event || "")
      if (kind === "error") throw new Error(`Start Plan 流内错误：${anthropicError(data) || ev.data.slice(0, 200)}`)
      if (kind === "message_start") {
        if (data.message?.id) state.id = data.message.id
        if (data.message?.model) state.model = data.message.model
        mergeUsage(data.message?.usage)
        if (!state.roleSent) {
          state.roleSent = true
          yield chunk({ role: "assistant" }, null, false)
        }
      } else if (kind === "content_block_start") {
        const cb = data.content_block
        if (cb?.type === "tool_use") {
          const idx = state.toolIndex++
          state.blockToTool.set(Number(data.index ?? 0), idx)
          yield chunk({ tool_calls: [{ index: idx, id: String(cb.id ?? ""), type: "function", function: { name: String(cb.name ?? ""), arguments: "" } }] }, null, false)
        }
      } else if (kind === "content_block_delta") {
        const d = data.delta ?? {}
        if (d.type === "text_delta") yield chunk({ content: String(d.text ?? "") }, null, false)
        else if (d.type === "thinking_delta") yield chunk({ reasoning_content: String(d.thinking ?? "") }, null, false)
        else if (d.type === "input_json_delta") {
          const idx = state.blockToTool.get(Number(data.index ?? 0))
          if (idx !== undefined) yield chunk({ tool_calls: [{ index: idx, function: { arguments: String(d.partial_json ?? "") } }] }, null, false)
        }
      } else if (kind === "message_delta") {
        mergeUsage(data.usage)
        if (data.delta?.stop_reason && !state.finishSent) {
          state.finishSent = true
          yield chunk({}, mapStop(data.delta.stop_reason), true)
        }
      } else if (kind === "message_stop") {
        if (!state.finishSent) {
          state.finishSent = true
          yield chunk({}, "stop", true)
        }
      }
    }
    if (!state.finishSent) {
      state.finishSent = true
      yield chunk({}, "stop", true)
    }
  }

  const encoder = new TextEncoder()
  let cancelled = false
  const stream = new ReadableStream({
    async start(controller) {
      try {
        for await (const frame of emit()) {
          if (cancelled) break
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`))
        }
        if (!cancelled) {
          controller.enqueue(encoder.encode("data: [DONE]\n\n"))
          controller.close()
        }
      } catch (err) {
        if (!cancelled) {
          try {
            const message = String(/** @type {any} */ (err)?.message ?? err).replace(/\n/g, " ")
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: { message, type: "upstream_stream_error" } })}\n\n`))
            controller.enqueue(encoder.encode("data: [DONE]\n\n"))
            controller.close()
          } catch {
            /* already closed */
          }
        }
      }
    },
    cancel(reason) {
      cancelled = true
      // 下游取消/断连时必须把上游 body 也取消，释放 Start Plan 网关的 in-flight 计数；
      // 否则网关会一直认为「进行中的请求过多」（3008），该设备后续请求全被拒。
      try {
        if (upstreamReader) return upstreamReader.cancel(reason).catch(() => {})
        return upstream.body?.cancel(reason).catch(() => {})
      } catch {
        return undefined
      }
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream", "x-magpie-provider": "cpa-start-plan" },
  })
}

/**
 * 发一次 Start Plan 请求；返回 OpenAI 兼容 Response。
 * @param {any} auth
 * @param {string|Uint8Array} body 已清洗的 OpenAI 请求体
 * @param {{ signal?: AbortSignal }} [opts]
 */
export async function startPlanChat(auth, body, opts = {}) {
  let parsed
  try {
    parsed = JSON.parse(typeof body === "string" ? body : Buffer.from(body).toString("utf8"))
  } catch {
    throw new Error("Start Plan 请求体不是合法 JSON")
  }
  const model = String(parsed?.model ?? "").trim()
  const stream = parsed?.stream === true
  const provider = providerOf(auth)
  const deviceMid = deviceFor(auth)
  const sessionId = sessionFor(auth)
  const anthropic = buildStartPlanBody(parsed, { model, stream, provider, deviceMid, sessionId })
  const headers = startPlanHeaders(auth, { sessionId, deviceMid, queryId: queryIdFor(sessionId, userTurnCount(parsed.messages)) })
  const res = await fetch(`${ ZCODE_API }${START_PLAN_PATH}`, {
    method: "POST",
    headers,
    body: JSON.stringify(anthropic),
    signal: opts.signal,
  })
  if (!res.ok) return { response: res, errorText: await res.text().catch(() => "") }
  if (stream) return { response: anthropicStreamToOpenAI(res, model) }
  const json = await res.json().catch(() => null)
  return { response: new Response(JSON.stringify(anthropicJsonToOpenAI(json, model)), { status: 200, headers: { "content-type": "application/json" } }) }
}

export const _internals = { PROMPT, buildStartPlanSystem, contextPrefixMessage, translateMessages, applyThinking, startPlanHeaders }
