import { jsonResponse, modelError, upstreamError } from "../../core/errors.mjs"
import { truncate } from "./util.mjs"
import { REALMS, regionOf } from "./context.mjs"

export function businessCode(text) {
  const s = String(text ?? "")
  if (!s.trim()) return 0
  try {
    const json = JSON.parse(s)
    const n = Number(json?.code ?? 0)
    if (Number.isFinite(n)) return n
  } catch {

  }
  const m = s.match(/"code"\s*:\s*"?(\d+)"?/)
  return m ? Number(m[1]) : 0
}

export function isModelNotRegistered(status, text) {
  if (Number(status) !== 400) return false
  if (businessCode(text) === 11102) return true
  const low = String(text ?? "").toLowerCase()
  return low.includes("11102") && low.includes("service info not found")
}

const INPUT_TOO_LARGE = [
  "maximum context length",
  "context length exceeded",
  "exceeds the context",
  "context window",
  "too many tokens",
  "input too long",
  "prompt too long",
  "request entity too large",
  "输入过长",
  "上下文过长",
  "超出上限",
]

export function isPromptTooLong(status, text) {
  const n = Number(status)
  if (n === 413) return true
  if (n !== 400 && n !== 404) return false
  if (businessCode(text) === 11115) return true
  const low = String(text ?? "").toLowerCase()
  if (low.includes("prompt is too long")) return true
  if (low.includes('"code":11115') || low.includes('"code":"11115"')) return true
  return INPUT_TOO_LARGE.some((m) => low.includes(m))
}

export function isChannelRiskControl(status, text) {
  if (Number(status) < 400) return false
  if (businessCode(text) === 11128) return true
  const low = String(text ?? "").replace(/ /g, "")

  return (
    low.includes('"code":11128') ||
    low.includes('"code":"11128"') ||
    low.includes('"code":11-128') ||
    low.includes('"code":"11-128"') ||
    low.includes("11-128")
  )
}

export function isWafBlocked(status, text) {
  if (Number(status) !== 403) return false
  const s = String(text ?? "")
  return !s.includes('"code":') && !s.includes('"msg":')
}

export function isModelScopedRateLimit(status, text) {
  if (Number(status) !== 429) return false
  if (businessCode(text) === 6004) return true
  const low = String(text ?? "").replace(/ /g, "")
  return low.includes('"code":6004') || low.includes('"code":"6004"')
}

export function parseResetAt(text, now = Date.now()) {
  const s = String(text ?? "")
  if (!s) return null
  const labelled = s.match(/将在\s*(\d{4}-\d{2}-\d{2})[ ](\d{2}:\d{2}:\d{2})\s*UTC\+8/)
  const loose = s.includes("重置") ? s.match(/(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/) : null
  const hit = labelled ?? loose
  if (!hit) return null

  const at = Date.parse(`${hit[1]}T${hit[2]}+08:00`)
  if (!Number.isFinite(at)) return null
  if (at <= now || at > now + 24 * 3600_000) return null
  return at
}

export function renderResetAt(at) {
  const d = new Date(at + 8 * 3600_000)
  const p = (n) => String(n).padStart(2, "0")
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(
    d.getUTCMinutes(),
  )}:${p(d.getUTCSeconds())} UTC+8`
}

const RATE_LIMITS = new Map()
const RATE_LIMIT_MAX = 512

export function noteModelRateLimit(uid, model, resetAt) {
  const key = `${String(uid ?? "")}\u0000${String(model ?? "").toLowerCase()}`
  const prev = RATE_LIMITS.get(key) ?? 0

  RATE_LIMITS.set(key, Math.max(prev, resetAt))
  if (RATE_LIMITS.size > RATE_LIMIT_MAX) {
    const now = Date.now()
    for (const [k, at] of RATE_LIMITS) if (at <= now) RATE_LIMITS.delete(k)
    while (RATE_LIMITS.size > RATE_LIMIT_MAX) RATE_LIMITS.delete(RATE_LIMITS.keys().next().value)
  }
}

export function modelRateLimitedUntil(uid, model, now = Date.now()) {
  const key = `${String(uid ?? "")}\u0000${String(model ?? "").toLowerCase()}`
  const at = RATE_LIMITS.get(key)
  if (!at) return 0
  if (at <= now) {
    RATE_LIMITS.delete(key)
    return 0
  }
  return at
}

export function resetRateLimits() {
  RATE_LIMITS.clear()
}

export function realmName(auth) {
  return (REALMS[regionOf(auth)] ?? REALMS.cn).name
}

export function responseForUpstream(status, text, ctx = {}) {
  const model = String(ctx.model ?? "")
  const auth = ctx.auth
  const uid = String(auth?.metadata?.uid ?? "")
  const detail = truncate(text, 240)

  if (isModelNotRegistered(status, text)) {
    return modelError(
      404,
      "model_not_registered",
      `模型未被 ${realmName(auth)} 的目录注册（code 11102 service info not found）。请改用该区域目录里的模型：模型列表以插件「模型」页的实际返回为准。原始：${detail}`,
    )
  }
  if (isModelScopedRateLimit(status, text)) {
    const declaredAt = parseResetAt(text)
    const at = declaredAt ?? Date.now() + 60_000
    const when = declaredAt ? `将于 ${renderResetAt(declaredAt)} 重置` : "稍后自动恢复"
    noteModelRateLimit(uid, model, at)
    return modelError(
      403,
      "model_rate_limited",
      `上游模型级频率限制（code 6004）——只有「${model || "当前模型"}」受限，同一账号的其他模型不受影响，${when}；期间请切换其他模型。原始：${detail}`,
    )
  }

  if (isPromptTooLong(status, text)) {
    return jsonResponse(
      {
        error: {
          type: "invalid_request_error",
          code: "prompt_too_long",
          message: `提示词超出模型上下文上限（请求级问题，与账号无关）。请缩短上下文或开新会话后重试。原始：${detail}`,
        },
      },
      400,
    )
  }
  if (isChannelRiskControl(status, text)) {
    return jsonResponse(
      {
        error: {
          type: "invalid_request_error",
          code: "channel_risk_control",
          message: `上游渠道风控（code 11128）——由请求特征或频率触发，与账号状态无关；请降低频率后重试。原始：${detail}`,
        },
      },
      400,
    )
  }
  if (isWafBlocked(status, text)) {
    return jsonResponse(
      {
        error: {
          type: "invalid_request_error",
          code: "waf_blocked",
          message: `请求被上游 WAF 拦截（裸 403，无业务信封）——通常是频率或网络出口问题，与账号无关；稍后重试。原始：${detail}`,
        },
      },
      400,
    )
  }

  const n = Number(status) || 0
  if (n === 401) {
    if (ctx.turingTokenMissing) {
      return jsonResponse(
        {
          error: {
            type: "upstream_401_no_device_token",
            code: "turing_required_401",
            message:
              "本次请求没有带 X-Device-Token（本机拿不到 WorkBuddy 的 Turing 设备令牌），WorkBuddy 因此回了 401 —— " +
              `不能据此判定登录态失效；账号保持登录态、没有花 refresh token。请装/升级官方 WorkBuddy 桌面端（含原生 turing-sdk）后重启 magpie。原始：${detail}`,
          },
        },
        401,
        { "x-magpie-sign-in": "kept" },
      )
    }
    const tokenRefused = /invalid_token/i.test(String(ctx.wwwAuthenticate ?? ""))
    const code = tokenRefused ? 0 : businessCode(text)
    if (!tokenRefused && !code) {
      return jsonResponse(
        {
          error: {
            type: "upstream_401_bare",
            code: "upstream_bare_401",
            message:
              `上游返回 401，但既没有 invalid_token 也没有 WorkBuddy 业务码（裸 401）——不能据此判定登录态失效；` +
              `账号保持原样、没有花 refresh token。原始：${detail}`,
          },
        },
        401,
        { "x-magpie-sign-in": "kept" },
      )
    }
    return jsonResponse(
      {
        error: {
          type: "authentication_error",
          code: "sign_in_expired",
          message: `CodeBuddy 登录态已失效，请重新登录。原始：${detail}`,
        },
      },
      401,
    )
  }
  if (n === 402) {
    return jsonResponse(
      {
        error: {
          type: "authentication_error",
          code: "sign_in_expired",
          message: `该账号积分/额度已耗尽（上游 402），按 sign-in 停用该账号；请充值或换一个账号。原始：${detail}`,
        },
      },
      401,
    )
  }
  if (n === 429) {

    return jsonResponse(
      { error: { type: "rate_limit_error", code: "rate_limited", message: `上游限流（429）。原始：${detail}` } },
      429,
    )
  }

  if (n >= 500 || n === 0) {
    return upstreamError(ctx.upstreamStatus ?? (n || 502), "upstream_error", `上游服务异常（HTTP ${n || "?"}）。原始：${detail}`)
  }

  if (n >= 400) {
    return jsonResponse(
      {
        error: {
          type: "invalid_request_error",
          code: `upstream_${n}`,
          message: `上游拒绝了这个请求（HTTP ${n}）。原始：${detail}`,
        },
      },
      n === 404 ? 404 : 400,
    )
  }

  return upstreamError(ctx.upstreamStatus ?? 502, "unexpected_status", `上游返回了意外状态（HTTP ${n}）。原始：${detail}`)
}

export function frameError(frame) {
  if (!frame || typeof frame !== "object") return null
  const code = Number(frame.code ?? 0)
  const err = frame.error
  if (!err && (!Number.isFinite(code) || code === 0)) return null
  const message = String(
    (err && (err.message ?? err.msg)) ?? frame.msg ?? frame.message ?? (err ? JSON.stringify(err) : `code ${code}`),
  )
  return { code: Number.isFinite(code) ? code : 0, message: truncate(message, 240) }
}