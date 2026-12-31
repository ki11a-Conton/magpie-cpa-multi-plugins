import { jsonResponse, modelError, upstreamError } from "../../core/errors.mjs"
import { truncate } from "./util.mjs"

const INPUT_TOO_LARGE = [
  "too long",
  "too many tokens",
  "context length",
  "maximum context",
  "context window",
  "request entity too large",
  "input too large",
  "输入过长",
  "内容过长",
  "上下文过长",
  "上下文长度",
  "超出模型上限",
]

export function isInputTooLarge(text) {
  const low = String(text ?? "").toLowerCase()
  return INPUT_TOO_LARGE.some((m) => low.includes(m))
}

export function businessCode(text) {
  const s = String(text ?? "")
  try {
    const json = JSON.parse(s)
    const n = Number(json?.code ?? json?.error?.code ?? 0)
    if (Number.isFinite(n) && n !== 0) return n
  } catch {

  }
  const m = s.match(/"code"\s*:\s*"?(-?\d+)"?/)
  return m ? Number(m[1]) : 0
}

export function isPlanLimitCode(code) {
  return code === 1005 || code === 4008
}

export function isModelMismatchCode(code) {
  return code === 4001
}

export function frameResponse(err) {
  const code = Number(err?.code ?? 0)
  const message = String(err?.message ?? "上游流内错误")
  const detail = truncate(message, 300)

  if (isInputTooLarge(message)) {
    return jsonResponse(
      {
        error: {
          type: "invalid_request_error",
          code: "input_too_large",
          message: `提示词超出模型上下文（请求级问题，与账号无关）。请缩短上下文或开新会话。原始：${detail}`,
        },
      },
      400,
    )
  }
  if (isPlanLimitCode(code)) {
    return jsonResponse(
      {
        error: {
          type: "insufficient_quota",
          code: "plan_quota_exhausted",
          message: `该账号的套餐额度已耗尽（上游 code ${code}）——这与积分余额是两本账，请稍后再试或换账号。原始：${detail}`,
        },
      },
      402,
    )
  }
  if (isModelMismatchCode(code)) {
    return modelError(
      404,
      "model_unavailable",
      `模型在当前 function 通道不可用（上游 code 4001，会话照常建立但流内被拒）。请换一个模型——` +
        `这是请求级失败，与账号状态无关。原始：${detail}`,
    )
  }
  if (code === 4023) {
    return modelError(404, "model_unknown", `上游不认识这个模型字段（code 4023）。原始：${detail}`)
  }

  if (code === 4011) {
    return jsonResponse(
      {
        error: {
          type: "rate_limit_error",
          code: "rate_limited",
          message:
            `Trae 上游拒绝（code 4011）：${detail}。插件已用 15 位设备 id + 64 位 machine id 的客户端形状重试过，` +
            `仍被拒——属于上游按账号的拒绝/限流（官方 App 可能仍可用），不是登录失效，也不要密集重试。`,
        },
      },
      429,
    )
  }
  if (code === 401 || code === 403) {
    return jsonResponse(
      {
        error: {
          type: "authentication_error",
          code: "sign_in_expired",
          message: `Trae 登录态已失效（流内 code ${code}），请重新登录。原始：${detail}`,
        },
      },
      401,
    )
  }
  return jsonResponse(
    {
      error: {
        type: "upstream_error",
        code: code ? `upstream_${code}` : "stream_error",
        message: truncate(message, 300),
      },
    },
    400,
  )
}

export function responseForUpstream(status, text, ctx = {}) {
  const n = Number(status) || 0
  const detail = truncate(text, 240)
  const code = businessCode(text)

  if (n === 413) {
    return jsonResponse(
      {
        error: {
          type: "invalid_request_error",
          code: "input_too_large",
          message: `请求体超出网关限制（413，请求级问题）。请缩短上下文。原始：${detail}`,
        },
      },
      400,
    )
  }
  if (isInputTooLarge(text) && n >= 400 && n < 500) {
    return jsonResponse(
      {
        error: {
          type: "invalid_request_error",
          code: "input_too_large",
          message: `提示词超出模型上下文（请求级问题，与账号无关）。原始：${detail}`,
        },
      },
      400,
    )
  }
  if (isPlanLimitCode(code)) {
    return jsonResponse(
      {
        error: {
          type: "insufficient_quota",
          code: "plan_quota_exhausted",
          message: `该账号的套餐额度已耗尽（上游 code ${code}）。原始：${detail}`,
        },
      },
      402,
    )
  }
  if (n === 401) {
    return jsonResponse(
      {
        error: {
          type: "authentication_error",
          code: "sign_in_expired",
          message: `Trae 登录态已失效，请重新登录。原始：${detail}`,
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
  if (code === 4011) {
    return jsonResponse(
      {
        error: {
          type: "rate_limit_error",
          code: "rate_limited",
          message:
            `Trae 上游拒绝（code 4011）：${detail}。插件已用 15 位设备 id + 64 位 machine id 的客户端形状重试过，` +
            `仍被拒——属于上游按账号的拒绝/限流（官方 App 可能仍可用），不是登录失效，也不要密集重试。`,
        },
      },
      429,
    )
  }

  if (n === 444) {
    return jsonResponse(
      {
        error: {
          type: "invalid_request_error",
          code: "edge_rejected",
          message: `上游 CDN 边缘拒绝（HTTP 444，请求级瞬时错误，与账号无关）；稍后重试。原始：${detail}`,
        },
      },
      400,
    )
  }
  if (isModelMismatchCode(code) || n === 404) {
    return modelError(404, "model_unavailable", `上游找不到这个模型或通道（HTTP ${n} / code ${code || "-"}）。原始：${detail}`)
  }
  // v5/generate answers HTTP 400 {"code":4023,"message":"model config not
  // found for …"} for a model it doesn't know — same classification as the v3
  // path's in-stream 4023 (frameResponse → 404 model_unknown).
  if (code === 4023) {
    return modelError(404, "model_unknown", `上游不认识这个模型字段（code 4023）。原始：${detail}`)
  }
  if (n >= 500 || n === 0) {
    return upstreamError(ctx.upstreamStatus ?? (n || 502), "upstream_error", `Trae 上游服务异常（HTTP ${n || "?"}）。原始：${detail}`)
  }
  return jsonResponse(
    {
      error: {
        type: "invalid_request_error",
        code: code ? `upstream_${code}` : `upstream_${n}`,
        message: `上游拒绝了这个请求（HTTP ${n}）。原始：${detail}`,
      },
    },
    n === 403 ? 403 : 400,
  )
}