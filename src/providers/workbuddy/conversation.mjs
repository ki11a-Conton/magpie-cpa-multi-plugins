import { createHash, randomBytes } from "node:crypto"
import { join } from "node:path"

import { cacheDir, readJson, writeJsonAtomic } from "../../core/store.mjs"

const SESSION_HEADERS = [
  "x-conversation-id",
  "x-session-id",
  "session-id",
  "x-thread-id",
  "x-chat-id",
  "conversation-id",
  "x-request-id",
]

function hashHex(...parts) {
  return createHash("sha256").update(parts.join("\u0000")).digest("hex")
}

function dashed(hex) {
  const h = String(hex)
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
}

function accountKey(auth) {
  const meta = auth?.metadata ?? {}
  const uid = String(meta.uid ?? "").trim() || String(auth?.accountId ?? "").trim()
  if (!uid) return ""
  return hashHex("workbuddy", uid).slice(0, 16)
}

export function accountSalt(auth) {
  const key = accountKey(auth)
  if (!key) return "no-account"
  const file = join(cacheDir("workbuddy-conv"), `${key}.json`)
  const stored = readJson(file)
  const salt = String(stored?.salt ?? "").trim()
  if (/^[0-9a-f]{32}$/.test(salt)) return salt
  const fresh = randomBytes(16).toString("hex")
  try {
    writeJsonAtomic(file, { salt: fresh, at: Date.now() })
  } catch {

  }
  return fresh
}

export function sessionKeyFromHeaders(headers) {
  if (!headers) return ""

  let get
  if (typeof headers.get === "function") get = (name) => String(headers.get(name) ?? "")
  else get = (name) => {
    for (const [k, v] of Object.entries(headers)) {
      if (String(k).toLowerCase() === name) return String(v ?? "")
    }
    return ""
  }
  for (const name of SESSION_HEADERS) {
    const v = get(name).trim()
    if (v) return `${name}:${v}`
  }
  return ""
}

export function firstUserText(messages) {
  const list = Array.isArray(messages) ? messages : []
  for (const m of list) {
    if (String(m?.role ?? "").toLowerCase() !== "user") continue
    const c = m?.content
    if (typeof c === "string") return c.trim()
    if (Array.isArray(c)) {
      const text = c
        .map((p) => (typeof p === "string" ? p : typeof p?.text === "string" ? p.text : ""))
        .join("")
        .trim()
      if (text) return text
    }
  }
  return ""
}

function lastMessageText(messages) {
  const list = Array.isArray(messages) ? messages : []
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i]
    if (!m) continue
    const c = m?.content
    if (typeof c === "string" && c.trim()) return `${m.role ?? ""}:${c.trim()}`
    if (Array.isArray(c)) {
      const text = c
        .map((p) => (typeof p === "string" ? p : typeof p?.text === "string" ? p.text : ""))
        .join("")
        .trim()
      if (text) return `${m.role ?? ""}:${text}`
    }
  }
  return ""
}

export function conversationIds(auth, opts = {}) {
  const salt = accountSalt(auth)
  const uid = String(auth?.metadata?.uid ?? "") || String(auth?.accountId ?? "") || "anon"
  const session = sessionKeyFromHeaders(opts.headers)
  const first = firstUserText(opts.messages)
  const conversationKey = session || (first ? `first:${hashHex(first)}` : "")

  const key = conversationKey || `account:${uid}`
  const conversationId = dashed(hashHex(salt, uid, "conv", key))

  const turnKey = `${(opts.messages ?? []).length}|${lastMessageText(opts.messages)}`
  const requestId = dashed(hashHex(salt, uid, "send", conversationId, turnKey))
  const raw = hashHex(salt, uid, "msg", requestId)

  const messageId = opts.officialMessageId === false ? dashed(raw) : raw.slice(0, 32)
  return {
    conversationId,
    requestId,
    messageId,
    keyed: session ? "session" : first ? "first-message" : "none",
  }
}
