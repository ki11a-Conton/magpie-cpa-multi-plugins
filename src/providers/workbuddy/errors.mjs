// 错误分流：把上游的拒绝分成「这个模型死了 / 这个账号要重登 / 上游抽风 / 请求本身有问题」。
//
// 分错一个就静默打死账号或整条路由：
//   · 11102 模型未注册 → **模型级**（403/404），只搁置这个模型
//   · 11115 提示词过长 / 11128 渠道风控 / 413 → **请求级**（400），账号健康
//   · 6004 模型级限流 → **模型级**（403），并把 (uid, model) 记进注册表快速失败到声明时刻
//   · 401 且 body 说的是模型 → 模型级；否则才是登录失效
//   · 402 积分耗尽 → 账号级（401 + sign-in 语义，让宿主别再用它）
//   · 5xx → 本地吸收重试，仍失败给 503 + X-Upstream-Status（绝不能裸 502）
//
// 依据：chat_error.go:35-436、model_ratelimit.go:38-242、errors.mjs（内核）。

import { jsonResponse, modelError, upstreamError } from "../../core/errors.mjs"
import { truncate } from "./util.mjs"
import { REALMS, regionOf } from "./context.mjs"

/** 上游业务错误信封 {code, msg}。 */
export function businessCode(text) {
  const s = String(text ?? "")
  if (!s.trim()) return 0
  try {
    const json = JSON.parse(s)
    const n = Number(json?.code ?? 0)
    if (Number.isFinite(n)) return n
  } catch {
    /* 非 JSON 信封，走子串路径 */
  }
  const m = s.match(/"code"\s*:\s*"?(\d+)"?/)
  return m ? Number(m[1]) : 0
}

/** 11102：模型未被该 realm 的目录注册（chat_error.go:35-45）。 */
export function isModelNotRegistered(status, text) {
  if (Number(status) !== 400) return false
  if (businessCode(text) === 11102) return true
  const low = String(text ?? "").toLowerCase()
  return low.includes("11102") && low.includes("service info not found")
}

/** 11115 / 413 / 过大词族：请求本身超上下文（chat_error.go:290-310）。 */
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

/** 11128：腾讯渠道风控，请求特征/频率问题（chat_error.go:317-328）。 */
export function isChannelRiskControl(status, text) {
  if (Number(status) < 400) return false
  if (businessCode(text) === 11128) return true
  const low = String(text ?? "").replace(/ /g, "")
  // 本地补丁（2026-10-21）：网关 body 用带横线的 "11-128"，旧检查只认 11128，
  // 真实 11-128 被错分到 credential fault。这里认上带横线的拼法。
  return (
    low.includes('"code":11128') ||
    low.includes('"code":"11128"') ||
    low.includes('"code":11-128') ||
    low.includes('"code":"11-128"') ||
    low.includes("11-128")
  )
}

/** 裸 403（无业务信封）= APISIX WAF 拦截页（chat_error.go:339-344）。 */
export function isWafBlocked(status, text) {
  if (Number(status) !== 403) return false
  const s = String(text ?? "")
  return !s.includes('"code":') && !s.includes('"msg":')
}

/** 6004：模型级频率限制（model_ratelimit.go:74-88）。 */
export function isModelScopedRateLimit(status, text) {
  if (Number(status) !== 429) return false
  if (businessCode(text) === 6004) return true
  const low = String(text ?? "").replace(/ /g, "")
  return low.includes('"code":6004') || low.includes('"code":"6004"')
}

/** 6004 文案里的声明式重置时刻（UTC+8 框定）。model_ratelimit.go:90-124。 */
export function parseResetAt(text, now = Date.now()) {
  const s = String(text ?? "")
  if (!s) return null
  const labelled = s.match(/将在\s*(\d{4}-\d{2}-\d{2})[ ](\d{2}:\d{2}:\d{2})\s*UTC\+8/)
  const loose = s.includes("重置") ? s.match(/(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/) : null
  const hit = labelled ?? loose
  if (!hit) return null
  // 网关用固定的 UTC+8 报时，与宿主时区无关
  const at = Date.parse(`${hit[1]}T${hit[2]}+08:00`)
  if (!Number.isFinite(at)) return null
  if (at <= now || at > now + 24 * 3600_000) return null
  return at
}

/** 把重置时刻渲染回上游自己的 UTC+8 说法。 */
export function renderResetAt(at) {
  const d = new Date(at + 8 * 3600_000)
  const p = (n) => String(n).padStart(2, "0")
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(
    d.getUTCMinutes(),
  )}:${p(d.getUTCSeconds())} UTC+8`
}

// ── (uid, model) → 解除时刻 的进程内注册表 ────────────────────────────────────
//
// 是「按账号+模型」的键，不是模块级单值 —— 宿主一个进程里跑所有账号，
// 用单个变量会让 A 号的 6004 波及 B 号。
const RATE_LIMITS = new Map()
const RATE_LIMIT_MAX = 512

export function noteModelRateLimit(uid, model, resetAt) {
  const key = `${String(uid ?? "")}\u0000${String(model ?? "").toLowerCase()}`
  const prev = RATE_LIMITS.get(key) ?? 0
  // 只延长、不缩短（model_ratelimit.go:161-177）
  RATE_LIMITS.set(key, Math.max(prev, resetAt))
  if (RATE_LIMITS.size > RATE_LIMIT_MAX) {
    const now = Date.now()
    for (const [k, at] of RATE_LIMITS) if (at <= now) RATE_LIMITS.delete(k)
    while (RATE_LIMITS.size > RATE_LIMIT_MAX) RATE_LIMITS.delete(RATE_LIMITS.keys().next().value)
  }
}

/** 该模型是否还在 6004 的封窗里。 */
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

/** 测试用：清空注册表。 */
export function resetRateLimits() {
  RATE_LIMITS.clear()
}

// ── 状态码 → 响应 ─────────────────────────────────────────────────────────────

/** 该 realm 的提示文案，用于 11102 的错误说明（chat_error.go:49-58）。 */
export function realmName(auth) {
  return (REALMS[regionOf(auth)] ?? REALMS.cn).name
}

/**
 * 把上游失败变成 magpie 认的 Response。
 *
 * @param {number} status 上游 HTTP 状态
 * @param {string} text 上游 body
 * @param {{ auth?: any, model?: string, upstreamStatus?: number }} [ctx]
 * @returns {Response}
 */
export function responseForUpstream(status, text, ctx = {}) {
  const model = String(ctx.model ?? "")
  const auth = ctx.auth
  const uid = String(auth?.metadata?.uid ?? "")
  const detail = truncate(text, 240)

  // 模型级：未注册 / 6004 / 4001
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

  // 请求级：账号没问题，这条请求本身不合法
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

  // 账号级
  const n = Number(status) || 0
  if (n === 401) {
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
    // 不是 6004（上面已处理）：凭证级限流，429 让宿主退避/换号
    return jsonResponse(
      { error: { type: "rate_limit_error", code: "rate_limited", message: `上游限流（429）。原始：${detail}` } },
      429,
    )
  }

  // 5xx 落到这里说明本地重试已用尽 → 503（可重试），原始码进 X-Upstream-Status。
  // ⚠ 这一支必须在「其余 4xx」之前判断，否则 5xx 会被当成请求级 400，
  //   宿主不会重试、也不会换账号。
  if (n >= 500 || n === 0) {
    return upstreamError(ctx.upstreamStatus ?? (n || 502), "upstream_error", `上游服务异常（HTTP ${n || "?"}）。原始：${detail}`)
  }

  // 其余 4xx：请求本身不合法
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

  // 2xx/3xx 不该走到这里；当成上游错处理，绝不返回裸 200
  return upstreamError(ctx.upstreamStatus ?? 502, "unexpected_status", `上游返回了意外状态（HTTP ${n}）。原始：${detail}`)
}

/**
 * 流内错误帧（HTTP 200 + `event:error` / {"code":N}）的分类。
 * 返回 null 表示「不是错误帧」。
 *
 * @param {any} frame 已解析的帧对象
 * @returns {{ code: number, message: string } | null}
 */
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