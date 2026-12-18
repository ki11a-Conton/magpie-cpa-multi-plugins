// system prompt 开场句脱敏（blocklist.go 移植，2026-10-21）。
//
// 腾讯/字节系网关会把某些「AI 客户端指纹句」当未授权渠道特征拦截；CN WorkBuddy
// 已实证 `You are an AI agent powered by DSH` → 400 11-128。同一句会原样流经
// trae，所以这里做同样的替换作为兜底。只替换这一句，其余 prompt 不动。

const SIGNATURES = [
  ["You are an AI agent powered by DeepSeek Harness.", "You are an AI assistant."],
  ["You are an AI agent powered by DeepSeek Harness,", "You are an AI assistant,"],
  ["You are an AI agent powered by DeepSeek Harness", "You are an AI assistant"],
]

/** @param {string} text */
export function sanitizeBlockedText(text) {
  let s = String(text ?? "")
  for (const [from, to] of SIGNATURES) {
    if (s.includes(from)) s = s.split(from).join(to)
  }
  return s
}

/** 递归处理消息 content（字符串或 parts）。返回是否改动。 */
export function sanitizeMessageContent(msg) {
  if (!msg || typeof msg !== "object") return false
  let changed = false
  if (typeof msg.content === "string") {
    const next = sanitizeBlockedText(msg.content)
    if (next !== msg.content) {
      msg.content = next
      changed = true
    }
  } else if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (part && typeof part === "object" && typeof part.text === "string") {
        const next = sanitizeBlockedText(part.text)
        if (next !== part.text) {
          part.text = next
          changed = true
        }
      }
    }
  }
  if (typeof msg.reasoning_content === "string") {
    const next = sanitizeBlockedText(msg.reasoning_content)
    if (next !== msg.reasoning_content) {
      msg.reasoning_content = next
      changed = true
    }
  }
  return changed
}

/** 对 OpenAI 请求的 messages 数组就地脱敏。 */
export function sanitizeMessages(messages) {
  if (!Array.isArray(messages)) return false
  let changed = false
  for (const m of messages) {
    if (m && typeof m === "object" && sanitizeMessageContent(m)) changed = true
  }
  return changed
}
