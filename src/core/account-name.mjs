// Account naming: `accountId` is the *name on the card*, `uid` is the identity.
//
// The rule that keeps biting plugins: an internal id (`iam::…`, a URN, a uuid)
// written into `accountId` is nearly impossible to undo later — renewal merges the
// old value back and the on-disk record keeps it. So: phone (masked) → nickname /
// email → empty string. Never invent, never fall back to an internal id.

/** Mask a phone number for display: `13812348000` → `138****8000`. */
export function maskPhone(value) {
  const digits = String(value ?? "").replace(/[^\d]/g, "")
  if (digits.length < 11) return ""
  const local = digits.length > 11 ? digits.slice(digits.length - 11) : digits
  return `${local.slice(0, 3)}****${local.slice(-4)}`
}

/** Does this string look like an internal identifier rather than a person's name? */
export function looksLikeIdentifier(value) {
  const s = String(value ?? "").trim()
  if (!s) return false
  if (/^(iam::|urn:|arn:|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$)/i.test(s)) return true
  if (/^\d{16,}$/.test(s)) return true // 64-bit / snowflake ids
  if (/^[0-9a-f]{24,}$/i.test(s)) return true
  // A long opaque token: no spaces, mostly alphanumeric, no vowel structure.
  if (s.length >= 28 && /^[A-Za-z0-9._~+/-]+$/.test(s) && !/\s/.test(s)) return true
  return false
}

/**
 * @param {{ name?: string, phone?: string, email?: string, urn?: string }} input
 * @returns {{ accountId: string, uid?: string }}
 */
export function resolveAccount(input = {}) {
  const { name, phone, email, urn } = input
  const tel = maskPhone(phone)
  if (tel) return { accountId: tel, ...(urn ? { uid: String(urn) } : {}) }

  for (const candidate of [name, email]) {
    const s = String(candidate ?? "").trim()
    if (!s || looksLikeIdentifier(s)) continue
    return { accountId: s.slice(0, 64), ...(urn ? { uid: String(urn) } : {}) }
  }
  return { accountId: "", ...(urn ? { uid: String(urn) } : {}) }
}
