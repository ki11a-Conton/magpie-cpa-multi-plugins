import { createHash } from "node:crypto"
import { newCosySession } from "./protocol.mjs"
import { regionOf } from "./context.mjs"

const sessions = new Map()

const MAX_ENTRIES = 64

function tokenFingerprint(token) {
  return createHash("sha256").update(String(token ?? ""), "utf8").digest("hex").slice(0, 16)
}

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

export function cosySessionFor(auth) {
  const uid = String(auth?.metadata?.uid ?? auth?.uid ?? "")
  const key = `${regionOf(auth)}|${uid}|${tokenFingerprint(auth?.access)}`
  const hit = sessions.get(key)
  if (hit) return hit.session

  const session = newCosySession(cosyIdentityOf(auth))
  if (sessions.size >= MAX_ENTRIES) {

    const oldest = sessions.keys().next()
    if (!oldest.done) sessions.delete(oldest.value)
  }
  sessions.set(key, { session, at: Date.now() })
  return session
}

export function invalidateCosySession(auth) {
  const uid = String(auth?.metadata?.uid ?? auth?.uid ?? "")
  for (const key of [...sessions.keys()]) {
    const parts = key.split("|")
    if (parts[1] === uid) sessions.delete(key)
  }
}
