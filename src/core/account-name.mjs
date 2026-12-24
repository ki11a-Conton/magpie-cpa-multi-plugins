export function maskPhone(value) {
  const digits = String(value ?? "").replace(/[^\d]/g, "")
  if (digits.length < 11) return ""
  const local = digits.length > 11 ? digits.slice(digits.length - 11) : digits
  return `${local.slice(0, 3)}****${local.slice(-4)}`
}

export function looksLikeIdentifier(value) {
  const s = String(value ?? "").trim()
  if (!s) return false
  if (/^(iam::|urn:|arn:|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$)/i.test(s)) return true
  if (/^\d{16,}$/.test(s)) return true
  if (/^[0-9a-f]{24,}$/i.test(s)) return true

  if (s.length >= 28 && /^[A-Za-z0-9._~+/-]+$/.test(s) && !/\s/.test(s)) return true
  return false
}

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
