export function headerSafe(value) {
  const s = String(value ?? "")
  if (!/[^\x20-\x7e]/.test(s)) return s
  const bytes = Buffer.from(s, "utf8")
  let out = ""
  for (const b of bytes) {
    out += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : "%" + b.toString(16).toUpperCase().padStart(2, "0")
  }
  return out
}

export function jsonResponse(body, status = 200, headers = {}) {

  const safe = { "content-type": "application/json; charset=utf-8" }
  for (const [k, v] of Object.entries(headers ?? {})) safe[k] = headerSafe(v)
  return new Response(JSON.stringify(body), { status, headers: safe })
}

export function modelError(status, code, message) {
  const safeStatus = status === 404 ? 404 : 403
  return jsonResponse({ error: { type: "model_error", code, message } }, safeStatus)
}

export function signInExpired(message = "登录已失效，请重新登录") {
  return Object.assign(new Error(message), { signIn: "expired" })
}

export function upstreamError(status, code, message, headers = {}) {
  return jsonResponse(
    { error: { type: "upstream_error", code, message } },
    503,
    { ...headers, "x-upstream-status": String(status) },
  )
}

export function classifyStatus(status, text = "") {
  const n = Number(status) || 0
  const body = String(text ?? "")

  const model_words = /(invalid[ _-]?model|model[ _-]?not[ _-]?found|no such model|unsupported model|model[ _-]?unavailable|not[ _-]?multimodal)/i
  const auth_words = /(unauthor|token[ _-]?expired|invalid[ _-]?token|sign[ _-]?in|login[ _-]?required|credential)/i

  if (n === 403 || n === 404) return { modelLevel: true, signIn: false, retriable: false, busy: false }
  if (n === 401) {
    if (model_words.test(body) && !auth_words.test(body)) {
      return { modelLevel: true, signIn: false, retriable: false, busy: false }
    }
    return { modelLevel: false, signIn: true, retriable: false, busy: false }
  }
  if (n === 429) return { modelLevel: false, signIn: false, retriable: true, busy: true }
  if (n === 408 || n === 425) return { modelLevel: false, signIn: false, retriable: true, busy: false }
  if (n >= 500) return { modelLevel: false, signIn: false, retriable: true, busy: n === 502 || n === 503 || n === 504 }
  return { modelLevel: false, signIn: false, retriable: false, busy: false }
}
