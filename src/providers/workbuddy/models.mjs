import { configToProvider, providerModel, readSnapshot, writeSnapshot } from "../../core/models.mjs"
import { OFFICIAL_CHAT_UA, PROVIDER, V3_CONFIG_CLI_UA, V3_CONFIG_UA, baseFor, regionOf, staticModels } from "./context.mjs"
import { v3ConfigHeaders } from "./headers.mjs"
import { withTuringDeviceToken } from "./turing.mjs"

const DISCOVERY_TIMEOUT_MS = 15_000

const NON_CHAT_PREFIXES = ["nes-", "completion-", "codewise-"]

export function isNonChat(m) {
  const id = String(m?.id ?? "").trim().toLowerCase()
  if (!id) return true
  if (NON_CHAT_PREFIXES.some((p) => id.startsWith(p))) return true
  if (m?.supportsExtra) return true
  const maxOut = Number(m?.maxOutput ?? 0)
  if (maxOut > 0 && maxOut <= 256) return true
  const tags = Array.isArray(m?.tags) ? m.tags : []
  if (tags.some((t) => String(t).trim().toLowerCase() === "text-to-image")) return true
  return false
}

function num(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string") {
    const n = Number.parseFloat(value)
    if (Number.isFinite(n)) return n
  }
  return 0
}

export function toProviderEntry(raw, url) {
  const id = String(raw?.id ?? "").trim()
  const name = String(raw?.name ?? "").trim() || id
  const input = num(raw?.maxInputTokens) || num(raw?.contextWindow)
  const output = num(raw?.maxOutputTokens) || num(raw?.maxTokens)
  const reasoning = raw?.reasoning && typeof raw.reasoning === "object" ? raw.reasoning : {}
  return providerModel({
    id,
    name,
    url,
    vision: Boolean(raw?.supportsImages) && !raw?.disabledMultimodal,
    tools: true,
    reasoning: Boolean(raw?.supportsReasoning) || (Array.isArray(reasoning.supportedEfforts) && reasoning.supportedEfforts.length > 0),
    context: input || undefined,
    output: output || undefined,
  })
}

export function parseV3Config(body) {
  const code = Number(body?.code ?? 0)
  if (code !== 0) throw new Error(`/v3/config 返回 code=${code}`)
  const models = body?.data?.models
  if (!Array.isArray(models)) throw new Error("/v3/config 响应里没有 data.models")
  const out = []
  const seen = new Set()
  for (const raw of models) {
    const id = String(raw?.id ?? "").trim()
    if (!id || raw?.disabled) continue
    if (isNonChat({ id, maxOutput: num(raw?.maxOutputTokens) || num(raw?.maxTokens), tags: raw?.tags, supportsExtra: raw?.supportsExtra })) {
      continue
    }
    const key = id.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(raw)
  }
  return out
}

async function fetchV3(auth, ua) {
  const region = regionOf(auth)
  const headers = await withTuringDeviceToken(v3ConfigHeaders(auth, ua), auth)
  const res = await fetch(`${baseFor(region)}/v3/config`, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`/v3/config HTTP ${res.status}`)
  const text = await res.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error(`/v3/config 不是 JSON（前 120 字：${text.slice(0, 120)}）`)
  }
  return parseV3Config(json)
}

function probesFor(region) {
  return region === "global" || region === "intl" ? [V3_CONFIG_UA, V3_CONFIG_CLI_UA] : [OFFICIAL_CHAT_UA, V3_CONFIG_UA]
}

export async function discoverModels(auth) {
  const region = regionOf(auth)
  const uas = probesFor(region)
  const results = await Promise.all(
    uas.map(async (ua) => {
      try {
        return await fetchV3(auth, ua)
      } catch {
        return null
      }
    }),
  )

  const merged = new Map()
  for (const list of results) {
    if (!list) continue
    for (const raw of list) {
      const key = String(raw.id).toLowerCase()
      if (!merged.has(key)) merged.set(key, raw)
    }
  }
  if (!merged.size) {
    const reasons = results.map((r) => (r ? "ok" : "fail")).join(",")
    throw new Error(`模型目录探测全部失败（realm=${region}, probes=${uas.length} → ${reasons}）`)
  }
  return [...merged.values()]
}

export function modelsHook() {
  return async (_provider, ctx = {}) => {
    const auth = ctx?.auth
    const region = auth ? regionOf(auth) : "cn"
    const url = `${baseFor(region)}/v2`
    const fallback = () => configToProvider(staticModels(), { url })

    if (!auth?.access) return fallback()
    const uid = String(auth?.metadata?.uid ?? auth?.uid ?? "").trim()
    const snapKey = uid ? `${PROVIDER}-${region}-${encodeURIComponent(uid)}` : ""

    try {
      const live = await discoverModels(auth)

      const table = {}
      for (const raw of live) {
        const entry = toProviderEntry(raw, url)
        table[entry.id] = entry
      }
      if (Object.keys(table).length) {
        if (snapKey) writeSnapshot(snapKey, table)
        return table
      }
    } catch {

    }

    const snap = snapKey ? readSnapshot(snapKey) : undefined
    if (snap?.models && Object.keys(snap.models).length) return snap.models
    return fallback()
  }
}