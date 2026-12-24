const SIGNATURES = [
  ["You are an AI agent powered by DeepSeek Harness.", "You are an AI assistant."],
  ["You are an AI agent powered by DeepSeek Harness,", "You are an AI assistant,"],
  ["You are an AI agent powered by DeepSeek Harness", "You are an AI assistant"],
]

export function sanitizeBlockedText(text) {
  let s = String(text ?? "")
  for (const [from, to] of SIGNATURES) {
    if (s.includes(from)) s = s.split(from).join(to)
  }
  return s
}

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

export function sanitizeMessages(messages) {
  if (!Array.isArray(messages)) return false
  let changed = false
  for (const m of messages) {
    if (m && typeof m === "object" && sanitizeMessageContent(m)) changed = true
  }
  return changed
}
