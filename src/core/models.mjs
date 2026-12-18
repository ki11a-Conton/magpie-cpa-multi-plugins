// Model entries — two shapes that are *not* interchangeable.
//
//   config hook  (`cfg.provider[id].models`)  → OpenCode `#quick` shape
//       { id, apiId, name, attachment, modalities: { input: ["text","image"], output: ["text"] },
//         tool_call: true, reasoning: false, limit: { context, output } }
//
//   provider.models (per account)             → OpenCode `Model` shape
//       { id, name, api: { id, url, npm }, status: "active",
//         capabilities: { reasoning, attachment, toolcall, input: {text,image,audio,video,pdf}, output: {text} },
//         limit: { context, output } }
//
// Mixing them up raises nothing: tool calling or image input just goes quietly false
// (HOOKS 十一之三). Two traps this file exists to close:
//   · `capabilities.input.image` must be a *boolean*. Omitting it means "vendor said
//     nothing", and magpie then votes with models.dev by bare model id — a text-only
//     model that shares a name with a vision model gets treated as vision-capable.
//   · `api.id` must be the upstream model id. Without it magpie sends the array index.

import { readJson, writeJsonAtomic, cacheDir } from "./store.mjs"
import { join } from "node:path"

export const DEFAULT_OUTPUT = 32_000
export const DEFAULT_CONTEXT = 128_000
export const SDK = "@ai-sdk/openai-compatible"

/** The five modality keys, all explicit. Never omit `image`. */
export const TEXT_INPUT = Object.freeze({ text: true, image: false, audio: false, video: false, pdf: false })
export const VISION_INPUT = Object.freeze({ text: true, image: true, audio: false, video: false, pdf: false })

/**
 * One entry in the `config` hook's static table.
 * @param {{ id: string, name?: string, apiId?: string, context?: number, output?: number,
 *           vision?: boolean, tools?: boolean, reasoning?: boolean, searches?: boolean,
 *           attachment?: boolean, free?: boolean, rate?: number|string, rateWas?: number|string,
 *           decide?: boolean, fast?: boolean, family?: string, release_date?: string }} m
 */
export function configModel(m) {
  const vision = Boolean(m.vision)
  /** @type {Record<string, any>} */
  const out = {
    id: m.id,
    name: m.name ?? m.id,
    attachment: m.attachment ?? vision,
    modalities: { input: vision ? ["text", "image"] : ["text"], output: ["text"] },
    tool_call: Boolean(m.tools),
    reasoning: Boolean(m.reasoning),
    limit: { context: positive(m.context, DEFAULT_CONTEXT), output: positive(m.output, DEFAULT_OUTPUT) },
  }
  if (m.apiId && m.apiId !== m.id) out.apiId = m.apiId
  if (m.searches) out.searches = true
  if (m.decide) out.decides = true
  if (m.fast) out.fast = true
  if (m.free !== undefined) out.free = Boolean(m.free)
  if (m.rate !== undefined) out.rate = m.rate
  if (m.rateWas !== undefined) out.rateWas = m.rateWas
  if (m.family) out.family = m.family
  if (m.release_date) out.release_date = m.release_date
  return out
}

/**
 * One entry for `provider.models`.
 * @param {Record<string, any>} m same fields as `configModel` plus `url`
 */
export function providerModel(m) {
  const vision = Boolean(m.vision)
  /** @type {Record<string, any>} */
  const out = {
    id: m.id,
    name: m.name ?? m.id,
    api: { id: m.apiId ?? m.id, url: m.url, npm: m.npm ?? SDK },
    status: "active",
    capabilities: {
      reasoning: Boolean(m.reasoning),
      attachment: m.attachment ?? vision,
      toolcall: Boolean(m.tools),
      input: vision ? { ...VISION_INPUT } : { ...TEXT_INPUT },
      output: { text: true },
    },
    limit: { context: positive(m.context, DEFAULT_CONTEXT), output: positive(m.output, DEFAULT_OUTPUT) },
  }
  if (m.searches) out.searches = true
  if (m.decide) out.decides = true
  if (m.fast) out.fast = true
  if (m.free !== undefined) out.free = Boolean(m.free)
  if (m.rate !== undefined) out.rate = m.rate
  if (m.rateWas !== undefined) out.rateWas = m.rateWas
  if (m.family) out.family = m.family
  if (m.release_date) out.release_date = m.release_date
  if (m.cost) out.cost = m.cost
  if (m.variants) out.variants = m.variants
  return out
}

/** Convert a config-shape table into a provider-shape table (used by the default `models` hook). */
export function configToProvider(table, { url, npm = SDK, apiIdOf } = {}) {
  /** @type {Record<string, any>} */
  const out = {}
  for (const [id, m] of Object.entries(table ?? {})) {
    const vision = Array.isArray(m?.modalities?.input) && m.modalities.input.includes("image")
    out[id] = providerModel({
      id,
      name: m?.name ?? id,
      apiId: apiIdOf ? apiIdOf(id, m) : m?.apiId,
      url,
      npm,
      context: m?.limit?.context,
      output: m?.limit?.output,
      vision,
      tools: Boolean(m?.tool_call),
      reasoning: Boolean(m?.reasoning),
      searches: Boolean(m?.searches),
      attachment: m?.attachment,
      free: m?.free,
      rate: m?.rate,
      rateWas: m?.rateWas,
      decide: Boolean(m?.decides),
      fast: Boolean(m?.fast),
      family: m?.family,
      release_date: m?.release_date,
    })
  }
  return out
}

/** Build a table from an array of descriptors (either shape). */
export function buildCatalog(list, { shape = "config", url, npm = SDK } = {}) {
  /** @type {Record<string, any>} */
  const out = {}
  for (const m of list ?? []) {
    if (!m?.id) continue
    out[m.id] = shape === "provider" ? providerModel({ url, npm, ...m }) : configModel(m)
  }
  return out
}

/**
 * Model catalogue snapshot: the last live list we managed to fetch. Three-state
 * degradation lives here — a transient failure returns the snapshot, never an empty
 * table (HOOKS 坑 17).
 */
export function snapshotPath(providerId) {
  return join(cacheDir(), `cpa-multi-plugins-models-${providerId}.json`)
}

export function readSnapshot(providerId) {
  const data = readJson(snapshotPath(providerId), undefined)
  if (!data || typeof data !== "object") return undefined
  const { models, at } = data
  if (!models || typeof models !== "object" || !Object.keys(models).length) return undefined
  return { models, at: Number(at) || 0 }
}

export function writeSnapshot(providerId, models) {
  if (!models || typeof models !== "object" || !Object.keys(models).length) return
  try {
    writeJsonAtomic(snapshotPath(providerId), { at: Date.now(), models })
  } catch {
    /* a snapshot is an optimisation, never a reason to fail a request */
  }
}

/**
 * Free-model rule (HOOKS 十一之二): `free` only when the vendor itself says the list
 * price is zero. `rate: 0` means "no multiplier was given" — it is *not* free.
 */
export function freeOf(model) {
  if (typeof model?.free === "boolean") return model.free
  const price = model?.cost
  if (!price) return false
  const nums = [price.input, price.output, price.cache_read, price.cache_write]
  return nums.every((n) => Number(n) === 0)
}

function positive(v, fallback) {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : fallback
}
