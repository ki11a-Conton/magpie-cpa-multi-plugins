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

export function carryCacheUsage(dst, src) {
  if (!dst || !src) return dst
  for (const k of CACHE_KEYS) {
    if (k in src && !(k in dst)) dst[k] = src[k]
  }
  return attachUsageCache(dst)
}
