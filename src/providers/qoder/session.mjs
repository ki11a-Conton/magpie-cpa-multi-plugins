// 每账号的 COSY 会话缓存。
//
// sign.go:51-54 的 cosySession 是「一份凭据一个会话，进程退出或 jobToken 换了
// 就重建」。在 magpie 里必须再加一条：**缓存键必须带账号**。
//
// 缓存键 = uid + access token 的指纹。用指纹而不是原始 token：
// 这个 Map 里不该出现明文凭据（进程被 dump 时就是泄露面），而且 token 一换
// 键自然变化，旧会话自动失效 —— 不需要谁记得去清。

import { createHash } from "node:crypto"
import { newCosySession } from "./protocol.mjs"
import { regionOf } from "./context.mjs"

/** @type {Map<string, { session: ReturnType<typeof newCosySession>, at: number }>} */
const sessions = new Map()

/** 缓存上限，防止长时间运行累积（账号数 × 轮换次数）。 */
const MAX_ENTRIES = 64

function tokenFingerprint(token) {
  return createHash("sha256").update(String(token ?? ""), "utf8").digest("hex").slice(0, 16)
}

/**
 * 从 magpie 的 auth 对象取 COSY 身份字段。
 *
 * 全部来自登录时落下的 metadata —— 这里**不猜**：缺 uid 就是缺，签名里那个
 * 字段留空串（Go 的 cosyIdentity 也允许空）。
 * @param {any} auth
 */
export function cosyIdentityOf(auth) {
  const meta = auth?.metadata ?? {}
  return {
    name: String(meta.nickname ?? ""),
    aid: String(meta.aid ?? ""),
    uid: String(meta.uid ?? auth?.uid ?? ""),
    yx_uid: String(meta.yxUid ?? ""),
    organization_id: String(meta.organizationId ?? ""),
    organization_name: String(meta.organizationName ?? ""),
    user_type: String(meta.userType ?? ""),
    security_oauth_token: String(auth?.access ?? ""),
    refresh_token: String(auth?.refresh ?? ""),
  }
}

/**
 * 取（或建）这个账号的会话。
 * @param {any} auth
 */
export function cosySessionFor(auth) {
  const uid = String(auth?.metadata?.uid ?? auth?.uid ?? "")
  const key = `${regionOf(auth)}|${uid}|${tokenFingerprint(auth?.access)}`
  const hit = sessions.get(key)
  if (hit) return hit.session

  const session = newCosySession(cosyIdentityOf(auth))
  if (sessions.size >= MAX_ENTRIES) {
    // 简单的 FIFO 淘汰：先插的最可能是 token 已轮换的旧会话
    const oldest = sessions.keys().next()
    if (!oldest.done) sessions.delete(oldest.value)
  }
  sessions.set(key, { session, at: Date.now() })
  return session
}

/**
 * 丢掉一个账号的全部会话。refresh 成功后必须调用：
 * `info` 里嵌着旧的 access/refresh token，不重建就还在拿旧凭据签名。
 * @param {any} auth
 */
export function invalidateCosySession(auth) {
  const uid = String(auth?.metadata?.uid ?? auth?.uid ?? "")
  for (const key of [...sessions.keys()]) {
    const parts = key.split("|")
    if (parts[1] === uid) sessions.delete(key)
  }
}

/** 测试用：清空并看大小。 */
export function _resetSessions() {
  sessions.clear()
}

export function _sessionCount() {
  return sessions.size
}