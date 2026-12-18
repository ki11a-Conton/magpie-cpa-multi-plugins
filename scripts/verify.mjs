// 一次性验收脚本（不随包发布）：把五个插件的声明逐项打出来。
//   node scripts/verify.mjs
import { readFileSync } from "node:fs"

const mod = await import("../index.mjs")
const names = Object.keys(mod).filter((k) => k.endsWith("Plugin"))
if (!names.length) throw new Error("没有 *Plugin 导出")

const rows = []
const ids = new Set()
for (const name of names) {
  const factory = mod[name]
  if (typeof factory !== "function") throw new Error(`${name} 不是函数（拿到 ${typeof factory}）`)
  const hooks = await factory({})
  const cfg = {}
  await hooks.config(cfg)
  const declared = Object.keys(cfg.provider)
  if (declared.length !== 1) throw new Error(`${name} 声明了 ${declared.length} 个 provider`)
  const id = declared[0]
  if (ids.has(id)) throw new Error(`provider id 重复：${id}`)
  ids.add(id)
  const p = cfg.provider[id]
  const methods = hooks.auth.methods.map((m) => m.type).join("+")
  rows.push({
    export: name,
    id,
    name: p.name,
    models: Object.keys(p.models).length,
    methods: hooks.auth.methods.length,
    "types": methods,
    icon: p ? "via auth" : "",
    usage: typeof hooks.auth.usage === "function" ? "yes" : "NO",
    checkin: typeof hooks.auth.checkin === "function" ? "yes" : "—",
    modelsHook: typeof hooks.provider.models === "function" ? "yes" : "NO",
  })
}
console.table(rows)

const reg = JSON.parse(readFileSync(new URL("../registry-entry.json", import.meta.url), "utf8"))
const missing = [...ids].filter((id) => !reg.providers.includes(id))
const extra = reg.providers.filter((id) => !ids.has(id))
if (missing.length) throw new Error(`registry-entry 缺：${missing.join(", ")}`)
if (extra.length) throw new Error(`registry-entry 多：${extra.join(", ")}`)

console.log(`\n✓ ${names.length} 个插件、${ids.size} 个 provider、registry-entry 一致`)
