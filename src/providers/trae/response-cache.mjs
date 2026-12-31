import { createHash } from "node:crypto"

function envTruthy(v) {
  return ["1", "true", "yes", "on"].includes(String(v ?? "").trim().toLowerCase())
}
function envInt(key, fallback) {
  const n = Number(String(process.env[key] ?? "").trim())
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

export function cacheConfig() {
  return {
    enabled: envTruthy(process.env.TRAE_CACHE),
    ttlMs: envInt("TRAE_CACHE_TTL", 300) * 1000,
    maxN: envInt("TRAE_CACHE_MAX", 128),
    maxEntry: envInt("TRAE_CACHE_MAX_BYTES", 8) * 1024 * 1024,
    scope: String(process.env.TRAE_CACHE_SCOPE ?? "").trim().toLowerCase() === "account" ? "account" : "shared",
  }
}

export function cacheKeyFor(auth, preparedBody, variant, cfg = cacheConfig(), channel = "legacy") {
  if (!cfg.enabled || !preparedBody) return null
  const h = createHash("sha256")
  h.update("trae-local-response-cache/v1\n")
  h.update(`variant=${variant}\n`)
  // v5/generate and the legacy llm_utils_chat answer differently for the same
  // prepared body; keep their cache entries apart when agent_v5 is toggled.
  h.update(`channel=${channel}\n`)
  if (cfg.scope === "account") h.update(`uid=${String(auth?.metadata?.uid ?? auth?.uid ?? "")}\n`)
  h.update(preparedBody)
  return h.digest("hex")
}

class LocalResponseCache {
  constructor() {

    this.entries = new Map()
  }
  lookup(key, cfg = cacheConfig(), now = Date.now()) {
    if (!key) return null
    const e = this.entries.get(key)
    if (!e) return null
    if (now - e.storedAt > cfg.ttlMs) {
      this.entries.delete(key)
      return null
    }

    this.entries.delete(key)
    this.entries.set(key, e)
    return { raw: cachedReplay(e.raw), ageMs: now - e.storedAt }
  }
  store(key, raw, cfg = cacheConfig(), now = Date.now()) {
    if (!key || !raw) return
    if (Buffer.byteLength(raw, "utf8") > cfg.maxEntry) return
    if (!cacheableStream(raw)) return
    if (this.entries.has(key)) this.entries.delete(key)
    this.entries.set(key, { raw, storedAt: now })
    while (this.entries.size > cfg.maxN) {
      this.entries.delete(this.entries.keys().next().value)
    }
  }
  clear() {
    this.entries.clear()
  }
}

export const responseCache = new LocalResponseCache()

export function cacheableStream(raw) {
  const s = String(raw ?? "")
  return s.includes("event:token_usage") && s.includes("event:done") && !s.includes("event:error")
}

export function cachedReplay(raw) {
  const lines = String(raw ?? "").split("\n")
  let cur = ""
  const out = []
  for (const line of lines) {
    const trimmed = line.replace(/\r$/, "")
    if (trimmed.startsWith("event:")) {
      cur = trimmed.slice(6).trim()
      out.push(line)
      continue
    }
    if (trimmed.startsWith("data:") && cur === "token_usage") {
      const body = trimmed.slice(5)
      try {
        const u = JSON.parse(body)
        const pt = Number(u?.prompt_tokens)
        if (Number.isFinite(pt) && pt >= 0) {
          u.cache_creation_input_tokens = 0
          u.cache_read_input_tokens = pt
          u.cache_creation_input_tokens_total = 0
          u.cache_read_input_tokens_total = pt
          out.push("data:" + JSON.stringify(u))
          continue
        }
      } catch {

      }
    }
    out.push(line)
  }
  return out.join("\n")
}

export function recordResponse(response, key, cfg = cacheConfig()) {
  if (!key || !response?.body) return response
  const [client, recorder] = response.body.tee()
  ;(async () => {
    try {
      const chunks = []
      for await (const chunk of recorder) chunks.push(Buffer.from(chunk))
      const raw = Buffer.concat(chunks).toString("utf8")
      responseCache.store(key, raw, cfg)
    } catch {

    }
  })()
  return new Response(client, { status: response.status, headers: response.headers })
}

export function resetResponseCache() {
  responseCache.clear()
}
