// 网关「软版本门」的可观测信号 —— 空确认包与网关业务码。
//
// 移植自 dj 2026-11-28 的 zcode-patched-source/anthropic_sse.go
// translateAnthropicResponseToOpenAI（zcode 0.4.0）+ gate_ack_test.go。
//
// 背景（dj 实测 2026-11-28）：官方客户端 4.0.0（11-23 发布）之后，网关对**旧版号**
// 的请求改回 HTTP 200 + `{"code":0,"msg":""}` —— 既没有 content 也没有 usage。
// 同一账号、同一文案：
//   3.17.2 → EMPTY-ACK（2/2）
//   4.0.0  → 完整 message，content 正常（2/2）
// 所以这是「软版本门」：请求体文案本身仍然被接受，网关只是按版本号降级响应。
//
// 危害不在协议，在**语义**：HTTP 200 看起来是成功，宿主不会换号/重试，客户端只看到
// 空回答。这条路径必须在插件层识别成错误，让宿主去重试。
//
// 我们只做 coding-plan 的 OpenAI 兼容路径（不做 anthropic 翻译），所以这里的判据是
// 「200 + 有 code 字段 + 没有 choices/content」——正是空包的形状。

/**
 * 判定一个 200 响应是不是网关的软门/拒绝包。
 *
 * @param {Response} response 上游响应（只读检查，不消费原 body）
 * @returns {Promise<null | { kind: "reject", code: number, msg: string, raw: string } | { kind: "empty", msg: string, raw: string }>}
 */
export async function classifyGateAck(response) {
  if (!response?.ok) return null

  // 流式响应肯定是真内容：SSE 不会长成网关确认包的样子，直接放行（也避免缓冲整条流）。
  const ct = String(response.headers?.get?.("content-type") ?? "").toLowerCase()
  if (ct.includes("event-stream")) return null
  // 非 JSON 的成功响应不归这里管
  if (ct && !ct.includes("json")) return null

  /** @type {any} */
  let json
  let raw = ""
  try {
    // clone() 让我们读副本：原响应体留给调用方（不踩「读了流就只剩第一段」）
    raw = await response.clone().text()
    json = JSON.parse(raw)
  } catch {
    return null
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) return null

  // 真正的补全响应有 choices（OpenAI 形状）；有就直接放行
  if (Array.isArray(json.choices) || (json.choices && typeof json.choices === "object")) return null
  // 没有 code 字段的 200 也不归这里管（交给正常的空响应处理）
  if (json.code === undefined || json.code === null) return null

  const code = Number(json.code)
  const msg = String(json.msg ?? json.message ?? "").trim()

  // code != 0：网关明确拒绝，带出码和文案
  if (Number.isFinite(code) && code !== 0) {
    return { kind: "reject", code, msg, raw: raw.slice(0, 400) }
  }

  // code == 0 但没有 content / choices —— 空确认包（软版本门）
  const hasContent = json.content !== undefined && json.content !== null && String(json.content) !== "null"
  const hasData = json.data !== undefined && json.data !== null
  if (!hasContent && !hasData) {
    return { kind: "empty", msg, raw: raw.slice(0, 300) }
  }

  // code==0 且带 data/content：可能是别的合法响应形状，放行
  return null
}
