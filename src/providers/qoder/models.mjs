import { createHash } from "node:crypto"
import { providerModel, readSnapshot, writeSnapshot } from "../../core/models.mjs"
import { accountKey } from "../../core/store.mjs"
import { PROVIDER, MODELS_PATH, siteOf, regionOf, staticModels } from "./context.mjs"
import { getJsonWithBody } from "./get-with-body.mjs"
import { cosyHeaders, qoderEncode } from "./protocol.mjs"
import { cosySessionFor } from "./session.mjs"

function normalizeRow(row, fallbackContext) {
  const key = String(row?.key ?? "").trim()
  if (!key) return undefined
  const ctx = Number(row?.max_input_tokens) > 0 ? Number(row.max_input_tokens) : fallbackContext
  return {
    id: key,
    name: String(row?.display_name ?? "").trim() || key,
    context: ctx,

    vision: false,
    tools: true,
    reasoning: Boolean(row?.is_reasoning),
  }
}

export async function fetchLiveModels(auth) {
  const site = siteOf(regionOf(auth))
  const url = site.gateway + MODELS_PATH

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

function snapshotKeyFor(auth) {
  if (!auth?.access) return undefined
  const uid = String(auth?.metadata?.uid ?? auth?.uid ?? auth?.accountId ?? "").trim()

  const identity = uid || createHash("sha256").update(String(auth.access), "utf8").digest("hex").slice(0, 16)
  return `${PROVIDER}-${regionOf(auth)}-${accountKey(identity)}`
}

export async function providerModels(provider, ctx = {}) {
  const auth = ctx?.auth
  const site = siteOf(regionOf(auth))

  const url = auth
    ? `${site.gateway}/algo/api/v2/service/pro/sse`
    : (provider?.api ?? `${site.gateway}/algo/api/v2/service/pro/sse`)
  const snapshotKey = snapshotKeyFor(auth)

  if (snapshotKey) {
    const live = await fetchLiveModels(auth)
    if (live) {
      const table = toProviderTable(live, url)

      writeSnapshot(snapshotKey, table)
      return table
    }
    const snap = readSnapshot(snapshotKey)
    if (snap?.models && Object.keys(snap.models).length) return snap.models
  }

  return toProviderTable(staticRows(), url)
}

function toProviderTable(rows, url) {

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
