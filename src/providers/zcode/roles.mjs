const LEGAL_ROLES = new Set(["system", "user", "assistant", "tool"])

export function normalizeRoles(messages) {
  if (!Array.isArray(messages)) return { messages, changed: false }
  let changed = false
  const out = messages.map((raw, index) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw
    const role = String(raw.role ?? "").trim().toLowerCase()

    if (role === "tool") {
      const hasId = String(raw.tool_call_id ?? raw.toolCallId ?? "").trim() !== ""
      if (!hasId) {
        changed = true
        return { ...raw, role: "user" }
      }
      return raw
    }

    if (LEGAL_ROLES.has(role)) return raw

    const m = { ...raw }
    switch (role) {
      case "developer":

        m.role = "system"
        break
      case "":
      default:

        m.role = "user"
        break
    }
    changed = true
    return m
  })

  return changed ? { messages: out, changed } : { messages, changed: false }
}

export function normalizeRequestBody(body) {
  if (typeof body !== "string" && !(body instanceof Uint8Array)) return { body, changed: false }
  const isBytes = body instanceof Uint8Array
  const text = isBytes ? Buffer.from(body).toString("utf8") : body

  let json
  try {
    json = JSON.parse(text)
  } catch {
    return { body, changed: false }
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) return { body, changed: false }
  if (!Array.isArray(json.messages) || json.messages.length === 0) return { body, changed: false }

  const { messages, changed } = normalizeRoles(json.messages)
  if (!changed) return { body, changed: false }

  json.messages = messages
  const next = JSON.stringify(json)
  return { body: isBytes ? Buffer.from(next, "utf8") : next, changed: true }
}
