// 插件侧本地应答缓存（response_cache.go 的 JS 移植，默认关闭）。
//
// 不是 KV/前缀缓存：上游 llm_utils_chat 没有缓存字段；这里做「完全相同的出站
// 请求体 → 直接回放上次的原始 SOLO SSE」。命中时把 token_usage 改写成
// cache_read_input_tokens=prompt_tokens / creation=0，让宿主看到全量命中。
//
// 环境变量（与源码一致）：
//   TRAE_CACHE=1            总开关（默认 off）
//   TRAE_CACHE_TTL=300      TTL 秒
//   TRAE_CACHE_MAX=128      LRU 条数
//   TRAE_CACHE_MAX_BYTES=8  单条上限 MB
//   TRAE_CACHE_SCOPE=shared shared（默认）/ account
//
// 默认关闭是正确性选择：相同请求两次的回答本来就可能不同，回放等于返回旧答案。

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

/** 计算缓存键：变体 + 出站请求字节（可选 uid）。返回 null 表示缓存关闭。 */
export function cacheKeyFor(auth, preparedBody, variant, cfg = cacheConfig()) {
  if (!cfg.enabled || !preparedBody) return null
  const h = createHash("sha256")
  h.update("trae-local-response-cache/v1\n")
  h.update(`variant=${variant}\n`)
  if (cfg.scope === "account") h.update(`uid=${String(auth?.metadata?.uid ?? auth?.uid ?? "")}\n`)
  h.update(preparedBody)
  return h.digest("hex")
}

class LocalResponseCache {
  constructor() {
    /** @type {Map<string, {raw:string, storedAt:number}>} */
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
    // LRU: refresh insertion order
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

/** 只有带 token_usage + done 且无 error 的流才值得缓存。 */
export function cacheableStream(raw) {
  const s = String(raw ?? "")
  return s.includes("event:token_usage") && s.includes("event:done") && !s.includes("event:error")
}

/** 把回放的 token_usage 改写成「全量缓存命中」。 */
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
        /* 解析不了就原样放行 */
      }
    }
    out.push(line)
  }
  return out.join("\n")
}

/** 把响应 body 分叉成客户端流 + 记录流；读完后若可缓存则存入。 */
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
      /* 记录失败不影响客户端 */
    }
  })()
  return new Response(client, { status: response.status, headers: response.headers })
}

export function resetResponseCache() {
  responseCache.clear()
}

export const _internals = { LocalResponseCache, envTruthy, envInt }
