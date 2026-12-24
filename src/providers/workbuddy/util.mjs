import { randomBytes } from "node:crypto"

export function randomHex(bytes = 16) {
  return randomBytes(bytes).toString("hex")
}

export function growthClientToken() {
  const b = randomBytes(16)
  const h = b.toString("hex")
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
}

export function officialMessageID() {
  return randomUUID().replaceAll("-", "")
}

export function randomUUID() {
  const b = randomBytes(16)
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const h = b.toString("hex")
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
}

export function truncate(text, max = 200) {
  const s = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim()
  return s.length > max ? `${s.slice(0, max)}…` : s
}

export function parseJson(text) {
  if (text && typeof text === "object") return text
  const s = String(text ?? "").trim()
  if (!s) return undefined
  try {
    return JSON.parse(s)
  } catch {
    return undefined
  }
}

export function uidFromToken(token) {
  const parts = String(token ?? "").trim().split(".")
  if (parts.length < 2) return ""
  let payload = parts[1].replace(/-/g, "+").replace(/_/g, "/")
  while (payload.length % 4) payload += "="

  let claims
  try {
    claims = JSON.parse(Buffer.from(payload, "base64").toString("utf8"))
  } catch {
    return ""
  }
  if (!claims || typeof claims !== "object") return ""
  for (const key of ["uid", "user_id", "userId", "sub"]) {
    const raw = claims[key]
    const v = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : ""
    if (!v) continue
    if (v.includes("://") || v.includes("@") || v.includes(" ")) continue
    return v
  }
  return ""
}

export function stringish(value) {
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  if (typeof value === "string") return value.trim()
  return ""
}