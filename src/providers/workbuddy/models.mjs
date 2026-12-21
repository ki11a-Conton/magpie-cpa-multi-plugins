// 模型目录：实时探测 `/v3/config`，失败退回本账号上次成功拉到的快照。
//
// 三态降级（HOOKS 坑 17）：新鲜成功 → 快照 → 静态引导表。
//
// 为什么是 `/v3/config`：它是官方 IDE 的配置目录，一条响应里就带全能力
// （contextWindow/maxInputTokens、maxOutputTokens、supportsImages、reasoning.efforts、
// tags、supportsExtra）。源的 enterprise 端点（/console/enterprises/personal/models）
// 只提供**排序权威**，能力仍靠 v3 覆盖 —— 为了「少而真」，这里只走 v3 一路，
// 并在 PORT.md 里记下未移植的那一路。
//
// UA 敏感：同一个账号，IDE 身份和 CLI 身份拿到的 roster 不同（各有对方没有的模型），
// 所以 global/intl 两个身份都探、按 IDE 优先求并集（models.go:681-692,827-840）。
//
// 依据：models.go:660-1047（v3 探测 + nonChat 过滤 + 能力映射）。

import { configToProvider, providerModel, readSnapshot, writeSnapshot } from "../../core/models.mjs"
import { PROVIDER, V3_CONFIG_CLI_UA, V3_CONFIG_UA, baseFor, regionOf, staticModels } from "./context.mjs"
import { v3ConfigHeaders } from "./headers.mjs"
import { withTuringDeviceToken } from "./turing.mjs"

const DISCOVERY_TIMEOUT_MS = 15_000

/** 999 类非对话模型的前缀：embedding / completion / code-only（models.go:908-938）。 */
const NON_CHAT_PREFIXES = ["nes-", "completion-", "codewise-"]

/**
 * 一个目录条目是不是「非对话模型」——选到它聊天必 11102/11133。
 * @param {{ id: string, maxOutput?: number, tags?: string[], supportsExtra?: boolean }} m
 */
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

/** 宽松数字（数字 / 数字字符串 / null）。models.go:947-963。 */
function num(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string") {
    const n = Number.parseFloat(value)
    if (Number.isFinite(n)) return n
  }
  return 0
}

/** 把 /v3/config 的一条模型条目映射成 provider 形状的一行。models.go:1133-1162。 */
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

/**
 * 解析 `/v3/config` 响应。
 * @param {any} body
 * @returns {any[]}
 */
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

/**
 * 探测一个身份的 `/v3/config`。
 * @param {any} auth
 * @param {string} ua
 */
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

/** cn 单探（IDE 身份）；global/intl 双探并求并集，IDE 字段优先。 */
function probesFor(region) {
  return region === "global" || region === "intl" ? [V3_CONFIG_UA, V3_CONFIG_CLI_UA] : [V3_CONFIG_UA]
}

/**
 * 实时目录（并集）。
 * @param {any} auth
 * @returns {Promise<any[]>}
 */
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
  /** @type {Map<string, any>} */
  const merged = new Map()
  for (const list of results) {
    if (!list) continue
    for (const raw of list) {
      const key = String(raw.id).toLowerCase()
      if (!merged.has(key)) merged.set(key, raw) // 先到的（IDE）字段优先
    }
  }
  if (!merged.size) {
    const reasons = results.map((r) => (r ? "ok" : "fail")).join(",")
    throw new Error(`模型目录探测全部失败（realm=${region}, probes=${uas.length} → ${reasons}）`)
  }
  return [...merged.values()]
}

/**
 * `provider.models`：这个账号能看到的模型。
 * @param {any} _provider
 * @param {{ auth?: any }} [ctx]
 */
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
      /** @type {Record<string, any>} */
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
      /* 落到快照/静态表 */
    }

    const snap = snapKey ? readSnapshot(snapKey) : undefined
    if (snap?.models && Object.keys(snap.models).length) return snap.models
    return fallback()
  }
}