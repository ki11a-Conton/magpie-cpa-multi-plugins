export const DEFAULT_TIMEOUT_MS = 30_000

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

export class HttpStatusError extends Error {
  constructor(status, text, url) {
    super(`HTTP ${status} ${shorten(text)}`)
    this.name = "HttpStatusError"
    this.status = status
    this.text = text
    this.url = url
  }
}

export function sleep(ms, signal) {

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

export function qs(params) {
  const out = new URLSearchParams()
  for (const [k, v] of Object.entries(params ?? {})) {
    if (v === undefined || v === null || v === "") continue
    out.set(k, String(v))
  }
  return out.toString()
}

export function cleanHeaders(headers) {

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
