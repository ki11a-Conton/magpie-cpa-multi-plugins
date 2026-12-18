// 小工具：随机 id、截断、JSON 安全解析、JWT 取 uid。
//
// 依据：helpers.go 的 randomHex、workbuddy 的 oauth.go:432-461（uidFromTokenClaims）、
//       redact.go 的截断口径。

import { randomBytes } from "node:crypto"

/** n 字节的 hex 串（会话头/请求 id 用）。 */
export function randomHex(bytes = 16) {
  return randomBytes(bytes).toString("hex")
}

/**
 * 虚线 hex id（growth.go growthClientToken）：16 个随机字节按 4-2-2-2-6 分组。
 * ⚠ 不是 v4 uuid（没有版本位）——官方 X-Conversation-ID 用这个形状。
 */
export function growthClientToken() {
  const b = randomBytes(16)
  const h = b.toString("hex")
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
}

/** 官方 CLI messageId：v4 uuid 去掉横线 → 32 位 hex（identity_headers.go officialMessageID）。 */
export function officialMessageID() {
  return randomUUID().replaceAll("-", "")
}

/** v4 格式 uuid（X-Conversation-Message-ID / acp-connection-id 用；镜像客户端 crypto.randomUUID()）。 */
export function randomUUID() {
  const b = randomBytes(16)
  b[6] = (b[6] & 0x0f) | 0x40 // version 4
  b[8] = (b[8] & 0x3f) | 0x80 // variant 10
  const h = b.toString("hex")
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
}

/** 截断成一行，日志/错误文案里用。 */
export function truncate(text, max = 200) {
  const s = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim()
  return s.length > max ? `${s.slice(0, max)}…` : s
}

/**
 * 宽松 JSON 解析：解析不了给 undefined，绝不抛。
 * @param {unknown} text
 */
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

/**
 * 从 access token 的 JWT payload 里取账号 uid（登录身份的兜底来源）。
 * 只认 uid/user_id/userId/sub，且排除 URI / 邮箱 / 带空格的 sub —— 它们是主体标识，不是账号 id。
 * 移植自 oauth.go:432-461。
 * @param {string} token
 */
export function uidFromToken(token) {
  const parts = String(token ?? "").trim().split(".")
  if (parts.length < 2) return ""
  let payload = parts[1].replace(/-/g, "+").replace(/_/g, "/")
  while (payload.length % 4) payload += "="
  /** @type {any} */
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

/** uid 可能回数字或字符串（oauth.go:412-425）。 */
export function stringish(value) {
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  if (typeof value === "string") return value.trim()
  return ""
}