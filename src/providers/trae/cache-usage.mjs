// Trae 上游 usage 的缓存维度归一（upstream/usage_cache.go 的 JS 移植，v0.12.79）。
//
// 上游 token_usage 事件本身带 Anthropic 形状的 cache_creation_input_tokens /
// cache_read_input_tokens（可能还有 *_total 变体）。插件之前只上报三个数，
// 宿主侧永远看不到缓存维度。这里把上游缓存键搬到回包 usage，并补出
// prompt_tokens_details（cached_tokens / cache_creation_tokens）；上游未上报
// 缓存维度时保持原样，不凭空造键。

const CACHE_KEYS = [
  "cache_creation_input_tokens",
  "cache_read_input_tokens",
  "cache_creation_input_tokens_total",
  "cache_read_input_tokens_total",
]

function usageInt(usage, key) {
  if (!usage || !(key in usage)) return 0
  const v = usage[key]
  if (typeof v === "number" && Number.isFinite(v)) return v
  if (typeof v === "string") {
    const n = Number(v.trim())
    return Number.isFinite(n) ? n : 0
  }
  return 0
}

function cacheTokensOf(usage) {
  let reported = false
  for (const k of CACHE_KEYS) {
    if (usage && k in usage) {
      reported = true
      break
    }
  }
  if (!reported) return { read: 0, creation: 0, reported: false }
  let read = usageInt(usage, "cache_read_input_tokens")
  if (read === 0) read = usageInt(usage, "cache_read_input_tokens_total")
  let creation = usageInt(usage, "cache_creation_input_tokens")
  if (creation === 0) creation = usageInt(usage, "cache_creation_input_tokens_total")
  return { read, creation, reported: true }
}

export function attachUsageCache(usage) {
  if (!usage || typeof usage !== "object") return usage
  const { read, creation, reported } = cacheTokensOf(usage)
  if (!reported) return usage
  const details = usage.prompt_tokens_details && typeof usage.prompt_tokens_details === "object" ? usage.prompt_tokens_details : {}
  if (!("cached_tokens" in details)) details.cached_tokens = read
  if (!("cache_creation_tokens" in details)) details.cache_creation_tokens = creation
  usage.prompt_tokens_details = details
  return usage
}

/** 把上游 usage（src）的缓存维度搬到回包 usage（dst）上。 */
export function carryCacheUsage(dst, src) {
  if (!dst || !src) return dst
  for (const k of CACHE_KEYS) {
    if (k in src && !(k in dst)) dst[k] = src[k]
  }
  return attachUsageCache(dst)
}
