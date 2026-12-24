import { readJson, writeJsonAtomic, cacheDir } from "./store.mjs"
import { join } from "node:path"

export const DEFAULT_OUTPUT = 32_000
export const DEFAULT_CONTEXT = 128_000
export const SDK = "@ai-sdk/openai-compatible"

export const TEXT_INPUT = Object.freeze({ text: true, image: false, audio: false, video: false, pdf: false })
export const VISION_INPUT = Object.freeze({ text: true, image: true, audio: false, video: false, pdf: false })

export function configModel(m) {
  const vision = Boolean(m.vision)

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

export function providerModel(m) {
  const vision = Boolean(m.vision)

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

export function configToProvider(table, { url, npm = SDK, apiIdOf } = {}) {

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

  }
}

function positive(v, fallback) {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : fallback
}
