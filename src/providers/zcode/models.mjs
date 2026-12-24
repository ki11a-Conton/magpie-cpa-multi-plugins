import { providerModel } from "../../core/models.mjs"
import { START_PLAN_MODELS, baseFor, planOf, PLAN_START, staticModels } from "./context.mjs"

function rowsFor(auth) {
  const all = Object.values(staticModels()).map((m) => ({
    id: m.id,
    name: m.name,
    context: m.limit?.context ?? 200_000,
    output: m.limit?.output ?? 64_000,
    vision: Array.isArray(m.modalities?.input) && m.modalities.input.includes("image"),
    tools: Boolean(m.tool_call),
    reasoning: Boolean(m.reasoning),
  }))

  if (planOf(auth) === PLAN_START) {
    return all.filter((m) => START_PLAN_MODELS.has(m.id.toLowerCase()))
  }
  return all
}

export async function providerModels(provider, ctx = {}) {
  const auth = ctx?.auth
  const url = baseFor(auth)

  const out = {}
  for (const row of rowsFor(auth)) {
    out[row.id] = providerModel({
      id: row.id,
      name: row.name,
      url,
      context: row.context,
      output: row.output,
      vision: row.vision,
      tools: row.tools,
      reasoning: row.reasoning,
    })
  }
  return out
}
