// Trae 的错误分流。
//
// 上游有三层失败面，分错一层就打死账号：
//   ① HTTP 状态（Classify）：401 会话失效 / 429 软限流 / 5xx 服务端
//   ② 业务码（JSON 或流内 frame）：1005、4008 = 套餐/配额耗尽；4001 = 模型在该
//      function 通道不可用（**请求级**，换账号也一样）；4023 = 未知模型字段
//   ③ 文案：输入过大（上下文超窗）是请求级问题，绝不该冷却账号
//
// 依据：upstream/client.go:101-190（Classify / MsgIndicatesInputTooLarge）、
//       upstream/solosse.go:59-106（流内业务码语义）。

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

/** 文案像不像「输入太大」。 */
export function isInputTooLarge(text) {
  const low = String(text ?? "").toLowerCase()
  return INPUT_TOO_LARGE.some((m) => low.includes(m))
}

/** 从 body 里取业务码（兼容裸 JSON 与 `"code":N` 子串）。 */
export function businessCode(text) {
  const s = String(text ?? "")
  try {
    const json = JSON.parse(s)
    const n = Number(json?.code ?? json?.error?.code ?? 0)
    if (Number.isFinite(n) && n !== 0) return n
  } catch {
    /* 非 JSON */
  }
  const m = s.match(/"code"\s*:\s*"?(-?\d+)"?/)
  return m ? Number(m[1]) : 0
}

/** 套餐/配额耗尽码（upstream/solosse.go:65）。 */
export function isPlanLimitCode(code) {
  return code === 1005 || code === 4008
}

/** 模型在当前通道不可用（upstream/solosse.go:73）。 */
export function isModelMismatchCode(code) {
  return code === 4001
}

/**
 * 流内业务错误 → 响应。
 * @param {{ code: number, message: string }} err
 */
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
  // 社区 trae 0.2.76 的错误表：4011 是 Trae 的限流（不是账号失效），统一 429。
  // 2026-12-18 补充：4011 最常见的成因是 device 形状不对（旧 16/32 vs 客户端 15/64），
  // loader 会先用派生 15/64 设备重试一次；能走到这里的都是「重试后仍被拒」。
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

/**
 * HTTP 层失败 → 响应。
 * @param {number} status
 * @param {string} text
 * @param {{ model?: string, upstreamStatus?: number }} [ctx]
 */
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
  // v0.12.86：444 是 volc-dcdn 的边缘拒绝，逐请求瞬时；不是账号问题。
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