// HTTP helpers shared by every provider.
//
// Two rules that matter downstream:
//   1. `req()` never throws on a non-2xx status — the caller has to decide whether
//      that status is a model-level failure, a sign-in failure or an upstream fault.
//      Throwing here would collapse those three into one and lose the distinction
//      magpie needs to keep a single bad model from killing a whole account.
//   2. `req()` reads the body. Never use it for a streaming chat call: those go
//      straight to `fetch()` so the Response body stays untouched (HOOKS §六).

/** Default per-request timeout. Upstreams in this family answer slowly on quota calls. */
export const DEFAULT_TIMEOUT_MS = 30_000

/**
 * @param {string} url
 * @param {{ method?: string, headers?: Record<string, string>, body?: unknown, timeoutMs?: number, signal?: AbortSignal }} [opts]
 * @returns {Promise<{ status: number, ok: boolean, headers: Headers, text: string, json: any, response: Response }>}
 */
export async function req(url, opts = {}) {
  const { method = "GET", headers = {}, body, timeoutMs = DEFAULT_TIMEOUT_MS, signal } = opts
  const init = { method, headers: cleanHeaders(headers) }
  if (body !== undefined && body !== null) {
    init.body = typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body)
  }

  const clock = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined
  const signals = [clock, signal].filter(Boolean)
  if (signals.length) init.signal = signals.length === 1 ? signals[0] : AbortSignal.any(signals)

  const response = await fetch(url, init)
  const text = await response.text()
  let json
  if (text) {
    try {
      json = JSON.parse(text)
    } catch {
      json = undefined
    }
  }
  return { status: response.status, ok: response.ok, headers: response.headers, text, json, response }
}

/** Raised by `reqJson` for a non-2xx status. Carries the body for diagnostics. */
export class HttpStatusError extends Error {
  constructor(status, text, url) {
    super(`HTTP ${status} ${shorten(text)}`)
    this.name = "HttpStatusError"
    this.status = status
    this.text = text
    this.url = url
  }
}

/**
 * Like `req()` but a non-2xx status becomes an `HttpStatusError`.
 * @returns {Promise<any>} parsed JSON (`{}` when the body was empty)
 */
export async function reqJson(url, opts = {}) {
  const res = await req(url, opts)
  if (!res.ok) throw new HttpStatusError(res.status, res.text, url)
  return res.json ?? {}
}

/** Sleep that a host `abort` signal can cut short. Resolves on abort instead of throwing. */
export function sleep(ms, signal) {
  // An already-aborted signal must return immediately: only listening for a future
  // abort would still wait the full ms (实测 pre-aborted 也等了 65ms)。
  if (signal?.aborted) return Promise.resolve()
  if (!(ms > 0)) return Promise.resolve()
  return new Promise((resolve) => {
    const t = setTimeout(done, ms)
    function done() {
      clearTimeout(t)
      signal?.removeEventListener?.("abort", done)
      resolve()
    }
    signal?.addEventListener?.("abort", done, { once: true })
  })
}

/** `qs({a:1,b:undefined})` → `"a=1"` (undefined / null / "" are dropped). */
export function qs(params) {
  const out = new URLSearchParams()
  for (const [k, v] of Object.entries(params ?? {})) {
    if (v === undefined || v === null || v === "") continue
    out.set(k, String(v))
  }
  return out.toString()
}

/** Join a base host and a path without doubling or losing the slash. */
export function joinUrl(base, path) {
  if (!path) return base
  if (/^https?:\/\//i.test(path)) return path
  return String(base).replace(/\/+$/, "") + "/" + String(path).replace(/^\/+/, "")
}

/** Drop undefined/null header values (fetch rejects some of them) and coerce the rest. */
export function cleanHeaders(headers) {
  /** @type {Record<string,string>} */
  const out = {}
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (v === undefined || v === null) continue
    out[k] = String(v)
  }
  return out
}

function shorten(text, max = 200) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim()
  return s.length > max ? s.slice(0, max) + "…" : s
}
