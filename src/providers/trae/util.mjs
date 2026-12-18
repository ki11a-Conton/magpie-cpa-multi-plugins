// 小工具：截断、宽松 JSON、base64url、设备身份随机串。

import { createHash, randomBytes, randomInt } from "node:crypto"

/** 一行化 + 截断（错误文案/日志用）。 */
export function truncate(text, max = 200) {
  const s = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim()
  return s.length > max ? `${s.slice(0, max)}…` : s
}

/** 宽松 JSON 解析。 */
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

/** base64url（无 padding），PKCE 用。 */
export function base64url(buf) {
  return Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

/**
 * PKCE：verifier 是 32 字节随机数的 base64url，challenge 是它的 S256。
 * 依据：helpers.go:73-87。
 */
export function pkcePair() {
  const verifier = base64url(randomBytes(32))
  const challenge = base64url(createHash("sha256").update(verifier).digest())
  return { verifier, challenge }
}

/** RFC 4122 UUID v4（登录 trace 与 machine id 都要求这个形状）。 */
function newUuidV4() {
  const b = randomBytes(16)
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const h = b.toString("hex")
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
}

/** UUID v4 的登录 trace id（PKCE 流程的 state）。 */
export function newLoginTraceId() {
  return newUuidV4()
}

/**
 * 15 位纯数字设备 id（真实客户端 device service 注册的形状）。
 *
 * ⚠ 2026-12-18 实测：Trae CN 的模型服务按形状区分——15 位数字 + 64 hex 会给 200，
 *   而旧的 16 位数字 + UUID 会被答流内 code 4011「exceeded the rate limit」，
 *   同一账号在官方 App 却正常。见 device.mjs 的排查记录。
 * @param {string} [variant] cn/solo → 15 位；intl → 19 位
 */
export function newDeviceId(variant = "cn") {
  const len = variant === "intl" ? 19 : 15
  let s = String(randomInt(1, 10))
  for (let i = 1; i < len; i++) s += String(randomInt(0, 10))
  return s
}

/**
 * 机器 id：CN 是 64 位 hex，Intl 是 32 位 hex（社区 trae 0.2.71+ 的实测形状）。
 * @param {string} [variant] cn/solo | intl
 */
export function newMachineId(variant = "cn") {
  const bytes = variant === "intl" ? 16 : 32
  return randomBytes(bytes).toString("hex")
}

/** 宽松取串（数字也认）。 */
export function stringish(value) {
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  if (typeof value === "string") return value.trim()
  return ""
}