// Error semantics — the single place where "how bad is this?" is decided.
//
// Getting this wrong does not raise: it quietly kills accounts or routes.
//   · a model-level failure reported as 401 makes magpie fail over to *every*
//     account and mark each one signed-out (HOOKS 二 · 坑 6)
//   · a bare 500/502 is not a retry signal for the host — it kills the route
//   · non-ASCII header values make `new Response()` throw a TypeError, so a
//     diagnostic header with a Chinese model name would break the request

/**
 * A response body/header value safe to put in an HTTP header (latin-1 only).
 * Non-ASCII is percent-encoded byte-wise, so the original stays readable in logs.
 */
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

/** JSON `Response` with every header value passed through `headerSafe`. */
export function jsonResponse(body, status = 200, headers = {}) {
  /** @type {Record<string,string>} */
  const safe = { "content-type": "application/json; charset=utf-8" }
  for (const [k, v] of Object.entries(headers ?? {})) safe[k] = headerSafe(v)
  return new Response(JSON.stringify(body), { status, headers: safe })
}

/**
 * A model-level failure: this model is unusable, the account is fine.
 * Always 403 or 404 — never 401 (HOOKS 二 · 坑 6).
 */
export function modelError(status, code, message) {
  const safeStatus = status === 404 ? 404 : 403
  return jsonResponse({ error: { type: "model_error", code, message } }, safeStatus)
}

/** Sign-in really is gone: mark this account, stop retrying until the user signs in. */
export function signInExpired(message = "登录已失效，请重新登录") {
  return Object.assign(new Error(message), { signIn: "expired" })
}

/** Is this error/status "the account needs to sign in again"? */
export function isSignInLoss(err) {
  if (!err) return false
  if (err.signIn === "expired") return true
  const status = Number(err.status ?? 0)
  return status === 401
}

/**
 * Absorb an upstream 5xx: the host does not retry 5xx, so a raw one ends the route.
 * Retries happen locally; when they are exhausted the caller returns 503 (retryable)
 * and keeps the original status in `X-Upstream-Status`.
 */
export function upstreamError(status, code, message, headers = {}) {
  return jsonResponse(
    { error: { type: "upstream_error", code, message } },
    503,
    { ...headers, "x-upstream-status": String(status) },
  )
}

/**
 * Classify an upstream status + body for the error path.
 * @returns {{ modelLevel: boolean, signIn: boolean, retriable: boolean, busy: boolean }}
 */
export function classifyStatus(status, text = "") {
  const n = Number(status) || 0
  const body = String(text ?? "")

  // A 401 is only "signed out" when the body says nothing about the model.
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

/**
 * Read magpie's sign-in channel headers.
 * `kept` = "this 401 was about something else, do not mark the account".
 */
export function parseSignInHeader(headers) {
  const get = (k) => (typeof headers?.get === "function" ? headers.get(k) : headers?.[k]) ?? undefined
  return {
    signIn: get("x-magpie-sign-in") ?? undefined,
    renewed: Boolean(get("x-magpie-sign-in-renewed") ?? get("x-magpie-renewed")),
  }
}

/** Header set that clears a sign-in flag after a successful renewal. */
export const SIGIN_RENEWED = { "x-magpie-sign-in": "renewed" }

/** Header set that keeps a 401 from marking the account. */
export const SIGIN_KEPT = { "x-magpie-sign-in": "kept" }
