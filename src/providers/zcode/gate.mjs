export async function classifyGateAck(response) {
  if (!response?.ok) return null

  const ct = String(response.headers?.get?.("content-type") ?? "").toLowerCase()
  if (ct.includes("event-stream")) return null

  if (ct && !ct.includes("json")) return null

  let json
  let raw = ""
  try {

    raw = await response.clone().text()
    json = JSON.parse(raw)
  } catch {
    return null
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) return null

  if (Array.isArray(json.choices) || (json.choices && typeof json.choices === "object")) return null

  if (json.code === undefined || json.code === null) return null

  const code = Number(json.code)
  const msg = String(json.msg ?? json.message ?? "").trim()

  if (Number.isFinite(code) && code !== 0) {
    return { kind: "reject", code, msg, raw: raw.slice(0, 400) }
  }

  const hasContent = json.content !== undefined && json.content !== null && String(json.content) !== "null"
  const hasData = json.data !== undefined && json.data !== null
  if (!hasContent && !hasData) {
    return { kind: "empty", msg, raw: raw.slice(0, 300) }
  }

  return null
}
