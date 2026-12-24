import { createHash, randomBytes, randomInt } from "node:crypto"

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

export function base64url(buf) {
  return Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

export function pkcePair() {
  const verifier = base64url(randomBytes(32))
  const challenge = base64url(createHash("sha256").update(verifier).digest())
  return { verifier, challenge }
}

function newUuidV4() {
  const b = randomBytes(16)
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const h = b.toString("hex")
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
}

export function newLoginTraceId() {
  return newUuidV4()
}

export function newDeviceId(variant = "cn") {
  const len = variant === "intl" ? 19 : 15
  let s = String(randomInt(1, 10))
  for (let i = 1; i < len; i++) s += String(randomInt(0, 10))
  return s
}

export function newMachineId(variant = "cn") {
  const bytes = variant === "intl" ? 16 : 32
  return randomBytes(bytes).toString("hex")
}

export function stringish(value) {
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  if (typeof value === "string") return value.trim()
  return ""
}