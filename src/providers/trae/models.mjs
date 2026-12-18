// 模型目录：CN/SOLO 走 `get_detail_param`，Intl 走 `GET /models`。
//
// CN 目录必须过滤三类**不可选**配置（upstream/client.go:476-551 对 38 条实测校准）：
//   · is_invisible_to_user = true —— 内部 subagent / 实验通道
//   · display_name 为空            —— 租户自定义占位模板
//   · config_switch = false        —— 已下线开关
//   外加 solo_agent-only 死键（在线聊天通道上必 4001）。
//
// 账号谱系决定目录：CN/SOLO 账号只看到 CN 名单，Intl 账号只看到带 `-intl` 的名单。
// 这样宿主的路由永远不可能把 Intl 模型派给 CN 凭证（派了也只能 403）。
//
// 依据：upstream/client.go:440-551、intlupstream/client.go:698-739、intl_main.go:280-320。

import { configToProvider, providerModel, readSnapshot, writeSnapshot } from "../../core/models.mjs"
import { CN, INTL, PROVIDER, sanitizeModelName, staticModels, variantOf } from "./context.mjs"
import { soloHeaders, intlHeaders } from "./headers.mjs"

const TIMEOUT_MS = 15_000

/** 在线聊天通道上必 4001 的死键（upstream/client.go:462-467，大小写不敏感）。 */
export const SOLO_AGENT_ONLY = new Set(["agnes-2.0-flash", "agnes-agent-x", "deepseek-v4-flash", "deepseek-v4-pro"])

/** 一条 get_detail_param 条目是不是用户可选的对话模型。 */
export function isSelectableConfig(cfg) {
  if (!cfg || typeof cfg !== "object") return false
  const name = String(cfg.config_name ?? "").trim()
  if (!name) return false
  if (cfg.config_switch === false) return false
  if (cfg.is_invisible_to_user === true) return false
  if (!String(cfg.display_config?.display_name ?? "").trim()) return false
  if (SOLO_AGENT_ONLY.has(name.toLowerCase())) return false
  return true
}

/**
 * 解析 get_detail_param 响应。
 * @param {any} json
 */
export function parseCnModels(json) {
  const list = json?.data?.config_info_list ?? json?.config_info_list ?? json?.Data?.config_info_list
  if (!Array.isArray(list)) throw new Error("get_detail_param 响应里没有 config_info_list")
  /** @type {{id: string, name: string, context: number}[]} */
  const out = []
  for (const cfg of list) {
    if (!isSelectableConfig(cfg)) continue
    out.push({
      id: String(cfg.config_name),
      name: String(cfg.display_config?.display_name ?? cfg.config_name),
      context: Number(cfg.context_window_tokens?.dev ?? 0) || 0,
    })
  }
  if (!out.length) throw new Error("目录里没有用户可选的模型")
  return out
}

/** 解析 Intl `/models`（data[].name）。 */
export function parseIntlModels(json) {
  const code = Number(json?.code ?? 0)
  if (code !== 0) throw new Error(`Intl /models 返回 code=${code}`)
  const list = Array.isArray(json?.data) ? json.data : []
  const out = []
  for (const m of list) {
    const name = String(m?.name ?? "").trim()
    if (!name) continue
    out.push({ id: `${name}-intl`, name, context: 0 })
  }
  if (!out.length) throw new Error("Intl /models 返回空列表")
  return out
}

/** 拉 CN/SOLO 目录。 */
async function fetchCnModels(auth, variant) {
  const res = await fetch(`${CN.agentHost}${CN.epModels}`, {
    method: "POST",
    headers: soloHeaders(auth, { stream: false }),
    body: JSON.stringify({
      function: "solo_work_lite",
      config_names: null,
      need_prompt: false,
      current_config_info: null,
      poly_prompt: true,
      mode_type: null,
      agent_type: null,
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`get_detail_param HTTP ${res.status}：${text.slice(0, 120)}`)
  let json
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error("get_detail_param 返回的不是 JSON")
  }
  void variant
  return parseCnModels(json)
}

/** 拉 Intl 目录。 */
async function fetchIntlModels(auth) {
  const res = await fetch(`${INTL.base}${INTL.epModels}`, {
    method: "GET",
    headers: intlHeaders(auth),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`Intl /models HTTP ${res.status}：${text.slice(0, 120)}`)
  let json
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error("Intl /models 返回的不是 JSON")
  }
  return parseIntlModels(json)
}

/** 静态表里属于该谱系的子集（目录拉不动时的兜底）。 */
export function staticFor(variant) {
  const table = staticModels()
  /** @type {Record<string, any>} */
  const out = {}
  for (const [id, m] of Object.entries(table)) {
    const intl = id.endsWith("-intl") || id === "auto" || id === "work"
    if (variant === "intl" ? intl : !intl) out[id] = m
  }
  return out
}

/**
 * `provider.models`：这个账号能看到的模型。
 * 三态：实时成功 → 快照 → 静态子集。
 */
export function modelsHook() {
  return async (_provider, ctx = {}) => {
    const auth = ctx?.auth
    const variant = auth ? variantOf(auth) : "cn"
    const url = variant === "intl" ? `${INTL.base}` : `${CN.agentHost}/api/agent/v3`
    const fallback = () => configToProvider(staticFor(variant), { url })
    if (!auth?.access) return fallback()

    const uid = String(auth?.metadata?.uid ?? auth?.uid ?? "").trim()
    // 快照是「这个账号上次成功的目录」，不能让同谱系其它账号继承。
    const snapKey = uid ? `${PROVIDER}-${variant}-${encodeURIComponent(uid)}` : ""
    try {
      const live = variant === "intl" ? await fetchIntlModels(auth) : await fetchCnModels(auth, variant)
      /** @type {Record<string, any>} */
      const table = {}
      for (const m of live) {
        const entry = providerModel({
          id: variant === "intl" ? m.id : sanitizeModelName(m.id, variant),
          name: m.name,
          url,
          vision: false,
          tools: true,
          reasoning: false,
          context: m.context || undefined,
          output: 32_000,
        })
        table[entry.id] = entry
      }
      // Intl 的两个虚拟名（auto/work）跟着账号谱系走
      if (variant === "intl") {
        for (const virtual of ["auto", "work"]) {
          if (!table[virtual]) {
            table[virtual] = providerModel({ id: virtual, name: virtual, url, tools: true, context: 200_000, output: 32_000 })
          }
        }
      }
      if (Object.keys(table).length) {
        if (snapKey) writeSnapshot(snapKey, table)
        return table
      }
    } catch {
      /* 落快照/静态 */
    }

    const snap = snapKey ? readSnapshot(snapKey) : undefined
    if (snap?.models && Object.keys(snap.models).length) return snap.models
    return fallback()
  }
}