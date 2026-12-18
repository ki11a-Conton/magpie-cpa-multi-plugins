// 模型目录 —— 固定目录（上游没有模型列表端点）。
//
// 源：upstream/cpa-multi-plugins/plugins/zcode/models.go
//
// 为什么没有「实时拉 + 快照降级」：coding-plan 是**套餐型**上游，模型集合由套餐
// 决定而不是由某个 /models 端点公布；源里也没有 discovery 调用，它直接返回
// zcodeModels()。所以这里照做：静态目录 + 按套餐收窄。

import { providerModel } from "../../core/models.mjs"
import { START_PLAN_MODELS, baseFor, planOf, PLAN_START, staticModels } from "./context.mjs"

/** 静态表 → 目录行。 */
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
  // start-plan（试用）网关只服务官方那三个模型（models.go filterPlanModels，
  // 依据是官方开源客户端的 zcode-builtin 目录）
  if (planOf(auth) === PLAN_START) {
    return all.filter((m) => START_PLAN_MODELS.has(m.id.toLowerCase()))
  }
  return all
}

/**
 * `provider.models` 实现。
 * @param {any} provider
 * @param {{ auth?: any }} [ctx]
 * @returns {Promise<Record<string, any>>}
 */
export async function providerModels(provider, ctx = {}) {
  const auth = ctx?.auth
  const url = baseFor(auth)
  /** @type {Record<string, any>} */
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

export const _internals = { rowsFor }