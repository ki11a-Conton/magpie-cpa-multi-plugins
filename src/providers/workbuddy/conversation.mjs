// 会话标识（X-Conversation-* 四兄弟）——决定上游提示词缓存能不能命中。
//
// 为什么需要这个文件（2026-12-18 实测）：
//
//   以前每个请求都新铸 X-Conversation-ID / X-Conversation-Request-ID /
//   acp-connection-id。WorkBuddy 的提示词缓存是**按会话**算的，于是同一条
//   完全相同的前缀永远 cache miss：
//
//     A 每次新会话头 × 2：hit=0    miss=2433  credit=0.09
//     B 复用同一套会话头：  hit=2304 miss=129   credit=0.01
//
//   也就是「用同一个 conversation id」能省掉 9 成 credit，而随机 id 一次都命不中。
//
// 社区 trae/workbuddy 插件的口径（magpie-community/plugins packages/workbuddy）：
//   · X-Conversation-ID = 调用方（magpie/OpenCode）给这次请求命名的 session，
//     没有就用这条对话的第一条 user 消息；两样都没有时**不要凭空造**——
//     凭空造的会话 id 会把一条对话拆成很多条，缓存和用量统计都跟着散。
//   · X-Conversation-Request-ID = 一次「用户发送」；同一次发送的多步
//     （工具结果回传、重试）用同一个，下一条消息换新的。
//   · id 用一个落在磁盘上的 salt 生成，magpie 重启后同一条对话的 id 不变。
//
// 我们的实现按同一口径：
//   sessionKey     ← 入站请求头里能找到的 session / conversation 标识
//   conversationKey← sessionKey，否则第一条 user 消息的哈希
//   salt           ← 每账号一份，落盘在 CPA_MULTI_CACHE_DIR/workbuddy-conv/
//
// 后果只有「同一个 conversation 内的请求共用 id」，不会跨账号复用：salt 与 uid
// 都进了哈希，两个账号永远不会拿到同一个 id（社区也明确「never the same ones
// under two X-User-Ids」）。

import { createHash, randomBytes } from "node:crypto"
import { join } from "node:path"

import { cacheDir, readJson, writeJsonAtomic } from "../../core/store.mjs"

/** 入站请求头里可能有会话标识的键（小写比较）。 */
const SESSION_HEADERS = [
  "x-conversation-id",
  "x-session-id",
  "session-id",
  "x-thread-id",
  "x-chat-id",
  "conversation-id",
  "x-request-id",
]

/** 把任意字符串哈希成 16 字节 hex。 */
function hashHex(...parts) {
  return createHash("sha256").update(parts.join("\u0000")).digest("hex")
}

/** 16 字节 hex → growthClientToken 的虚线形状（8-4-4-4-12，非 v4）。 */
function dashed(hex) {
  const h = String(hex)
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
}

/** 账号键（uid 优先，不含 token）。 */
function accountKey(auth) {
  const meta = auth?.metadata ?? {}
  const uid = String(meta.uid ?? "").trim() || String(auth?.accountId ?? "").trim()
  if (!uid) return ""
  return hashHex("workbuddy", uid).slice(0, 16)
}

/** 每账号一份 salt，落盘复用；读不到就新建。 */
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
    /* 缓存写不进去就别写，id 照样能用 */
  }
  return fresh
}

/** 从入站请求头里取会话标识（Headers 或普通对象都认）。 */
export function sessionKeyFromHeaders(headers) {
  if (!headers) return ""
  /** @type {(name: string) => string} */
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

/** 第一条 user 消息的文本（content 可能是字符串或分块数组）。 */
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

/** 最近一条消息的文本（判断「是不是同一次发送」）。 */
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

/**
 * 算出这次请求该用的三个会话 id。
 *
 * @param {any} auth
 * @param {{ headers?: any, messages?: any[], officialMessageId?: boolean }} [opts]
 * @returns {{ conversationId: string, requestId: string, messageId: string, keyed: "session"|"first-message"|"none" }}
 */
export function conversationIds(auth, opts = {}) {
  const salt = accountSalt(auth)
  const uid = String(auth?.metadata?.uid ?? "") || String(auth?.accountId ?? "") || "anon"
  const session = sessionKeyFromHeaders(opts.headers)
  const first = firstUserText(opts.messages)
  const conversationKey = session || (first ? `first:${hashHex(first)}` : "")
  // 两样都没有：仍然给一个稳定值（按账号），别用随机——随机会让每次都 miss，
  // 而按账号至少同一账号的重复前缀还能命中。
  const key = conversationKey || `account:${uid}`
  const conversationId = dashed(hashHex(salt, uid, "conv", key))
  // 一次「用户发送」：同一条末尾消息 + 同样的消息条数 → 同一个 request id，
  // 这样重试、工具结果回传不会各自算成一次新的发送。
  const turnKey = `${(opts.messages ?? []).length}|${lastMessageText(opts.messages)}`
  const requestId = dashed(hashHex(salt, uid, "send", conversationId, turnKey))
  const raw = hashHex(salt, uid, "msg", requestId)
  // CN 走官方 CLI 的 32 位 hex；Global/Intl 保持虚线 id
  const messageId = opts.officialMessageId === false ? dashed(raw) : raw.slice(0, 32)
  return {
    conversationId,
    requestId,
    messageId,
    keyed: session ? "session" : first ? "first-message" : "none",
  }
}

export const _internals = { dashed, hashHex, lastMessageText, SESSION_HEADERS }