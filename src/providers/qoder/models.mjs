// 每个账号能看到的模型目录。
//
// 源：upstream/cpa-multi-plugins/plugins/qoder/models.go（callModelsAPI）
//
// 三级降级（models.go:130-141 的诚实度）：实时目录 → 落盘快照 → 静态表。
// 源里还有一层「同区兄弟账号代拉」，magpie 的 provider.models 拿不到别的账号，
// 所以没有移植（PORT.md 记了原因）。

import { createHash } from "node:crypto"
import { providerModel, readSnapshot, writeSnapshot } from "../../core/models.mjs"
import { accountKey } from "../../core/store.mjs"
import { PROVIDER, MODELS_PATH, siteOf, regionOf, staticModels } from "./context.mjs"
import { getJsonWithBody } from "./get-with-body.mjs"
import { cosyHeaders, qoderEncode } from "./protocol.mjs"
import { cosySessionFor } from "./session.mjs"

/** 上游 chat 场景的一行 → 我们的目录行（models.go:266-274）。 */
function normalizeRow(row, fallbackContext) {
  const key = String(row?.key ?? "").trim()
  if (!key) return undefined
  const ctx = Number(row?.max_input_tokens) > 0 ? Number(row.max_input_tokens) : fallbackContext
  return {
    id: key,
    name: String(row?.display_name ?? "").trim() || key,
    context: ctx,
    // 上游 body 没有图像字段（body.go:298），目录里也必须说 false
    vision: false,
    tools: true,
    reasoning: Boolean(row?.is_reasoning),
  }
}

/**
 * 实时拉一次目录。任何失败都返回 undefined（调用方降级），不抛。
 * @param {any} auth
 * @returns {Promise<Array<any> | undefined>}
 */
export async function fetchLiveModels(auth) {
  const site = siteOf(regionOf(auth))
  const url = site.gateway + MODELS_PATH
  // ⚠ 签名覆盖请求体，签的必须是**发出去的那一份**：先 encode 再签，且 GET
  //   也要带 body（models.go:231-238：签 "{}" 却不发 → 403 Signature invalid）。
  const wire = qoderEncode("{}")
  try {
    const session = cosySessionFor(auth)
    const headers = cosyHeaders(session, {
      uid: String(auth?.metadata?.uid ?? auth?.uid ?? ""),
      body: wire,
      url,
      sse: false,
      accept: "application/json",
    })
    const res = await getJsonWithBody(url, { headers, body: wire, timeoutMs: 15_000 })
    if (!res.ok) return undefined
    const chat = res.json?.chat
    if (!Array.isArray(chat)) return undefined
    const rows = chat
      .filter((row) => row?.enable === true)
      .map((row) => normalizeRow(row, 180_000))
      .filter(Boolean)
    return rows.length ? rows : undefined
  } catch {
    return undefined
  }
}

/** 静态表 → 目录行（与 fetchLiveModels 同形）。 */
function staticRows() {
  return Object.values(staticModels()).map((m) => ({
    id: m.id,
    name: m.name,
    context: m.limit?.context ?? 180_000,
    vision: false,
    tools: Boolean(m.tool_call),
    reasoning: Boolean(m.reasoning),
  }))
}

/** 目录是账号/区域相关的，快照键也必须如此；未登录不读任何账号快照。 */
function snapshotKeyFor(auth) {
  if (!auth?.access) return undefined
  const uid = String(auth?.metadata?.uid ?? auth?.uid ?? auth?.accountId ?? "").trim()
  // userinfo 失败时没有 uid，用 access 的不可逆指纹隔离，绝不把 token 写进文件名。
  const identity = uid || createHash("sha256").update(String(auth.access), "utf8").digest("hex").slice(0, 16)
  return `${PROVIDER}-${regionOf(auth)}-${accountKey(identity)}`
}

/**
 * `provider.models` 的实现（OpenCode Model 形状）。
 * @param {any} provider
 * @param {{ auth?: any }} [ctx]
 * @returns {Promise<Record<string, any>>}
 */
export async function providerModels(provider, ctx = {}) {
  const auth = ctx?.auth
  const site = siteOf(regionOf(auth))
  // config.api 只是 CN 的代表值；有账号上下文时必须按该账号区域重写。
  const url = auth
    ? `${site.gateway}/algo/api/v2/service/pro/sse`
    : (provider?.api ?? `${site.gateway}/algo/api/v2/service/pro/sse`)
  const snapshotKey = snapshotKeyFor(auth)

  if (snapshotKey) {
    const live = await fetchLiveModels(auth)
    if (live) {
      const table = toProviderTable(live, url)
      // 快照只存这个账号的目录，不存凭据，也绝不喂给另一个账号。
      writeSnapshot(snapshotKey, table)
      return table
    }
    const snap = readSnapshot(snapshotKey)
    if (snap?.models && Object.keys(snap.models).length) return snap.models
  }

  return toProviderTable(staticRows(), url)
}

/**
 * @param {Array<any>} rows
 * @param {string} url
 * @returns {Record<string, any>}
 */
function toProviderTable(rows, url) {
  /** @type {Record<string, any>} */
  const out = {}
  for (const row of rows) {
    out[row.id] = providerModel({
      id: row.id,
      name: row.name,
      url,
      context: row.context,
      output: 32_768,
      vision: false,
      tools: row.tools,
      reasoning: row.reasoning,
    })
  }
  return out
}

export const _internals = { normalizeRow, toProviderTable, staticRows }