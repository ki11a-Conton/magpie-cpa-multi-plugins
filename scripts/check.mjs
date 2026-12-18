#!/usr/bin/env node
// Shape gate. Checks the one thing the host keys on (named exports → plugins) and the
// nine hooks' shapes, then the traps that raise nothing at runtime.
//
// Exit 0 = passes. Exit 1 = something is wrong; every failure is printed with the law
// it breaks. No network calls, no writes.

import { readFileSync, existsSync, readdirSync, statSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const failures = []
const warnings = []

const fail = (msg) => failures.push(msg)
const warn = (msg) => warnings.push(msg)

// ── package.json ──────────────────────────────────────────────────────────────
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
// npm scoped 名（@scope/name）合法：skill 的 check-plugin 要求 @author/name 形状，
// scope 内的短名沿用同一 slug 规则。
const npmName = (pkg.name ?? "").replace(/^@[^/]+\//, "")
if (!/^[a-z0-9][a-z0-9._-]*$/.test(npmName)) fail(`package.json name 必须是 slug（@scope/name 的 name 段不能有空格）：${pkg.name}`)
if (!pkg.version) fail("package.json 缺 version")
if (pkg.type !== "module") fail('package.json 缺 "type": "module"')
if (!pkg.magpie?.name) warn("package.json 缺 magpie.name（卡片显示名）")
if (!pkg.magpie?.icon) warn("package.json 缺 magpie.icon（插件图标；缺了用宿主默认图）")
const kw = new Set(pkg.keywords ?? [])
for (const k of ["magpie", "opencode", "plugin"]) if (!kw.has(k)) fail(`package.json keywords 缺 "${k}"（Discover 搜不到）`)

// ── entry ────────────────────────────────────────────────────────────────────
const entry = join(root, "index.mjs")
if (!existsSync(entry)) {
  fail("缺 index.mjs")
} else {
  let mod
  try {
    // A Windows absolute path is not a valid ESM specifier — it needs a file:// URL.
    mod = await import(pathToFileURL(entry).href)
  } catch (err) {
    fail(`index.mjs 导入失败：${err?.message ?? err}`)
  }

  const pluginNames = mod ? Object.keys(mod).filter((k) => k.endsWith("Plugin")) : []
  if (!pluginNames.length) fail("index.mjs 没有任何以 Plugin 结尾的具名导出（宿主要靠它认插件）")

  const seenProviders = new Map()
  for (const name of pluginNames) {
    const factory = mod[name]
    if (typeof factory !== "function") {
      fail(`${name} 不是函数 —— 宿主会把它当插件调用`)
      continue
    }
    let hooks
    try {
      hooks = await factory({})
    } catch (err) {
      fail(`${name}({}) 抛错：${err?.message ?? err}`)
      continue
    }
    if (!hooks?.config || !hooks?.auth || !hooks?.provider) {
      fail(`${name} 返回的对象缺 config / auth / provider`)
      continue
    }

    // ① config
    const cfg = {}
    try {
      await hooks.config(cfg)
    } catch (err) {
      fail(`${name}.config 抛错：${err?.message ?? err}`)
      continue
    }
    const ids = Object.keys(cfg.provider ?? {})
    if (ids.length !== 1) fail(`${name}.config 声明了 ${ids.length} 个 provider（每个插件只该有一个）`)
    const id = ids[0]
    if (!id) continue
    if (seenProviders.has(id)) fail(`provider id 重复：${id}（${seenProviders.get(id)} 与 ${name}）`)
    seenProviders.set(id, name)

    const prov = cfg.provider[id]
    if (!prov.name) fail(`${name}: provider ${id} 缺 name`)
    if (!prov.npm) fail(`${name}: provider ${id} 缺 npm`)
    if (!prov.api) fail(`${name}: provider ${id} 缺 api`)
    const models = prov.models
    if (!models || typeof models !== "object" || Array.isArray(models)) {
      fail(`${name}: provider ${id} 的 models 必须是对象（数组会被存成下标）`)
    } else if (!Object.keys(models).length) {
      fail(`${name}: provider ${id} 的 models 是空的 —— 未登录时就是「0 models」`)
    } else {
      for (const [slot, m] of Object.entries(models)) {
        if (m?.id !== slot) fail(`${name}: 模型「${slot}」的 id 必须是槽位名（收到 ${m?.id}）`)
        if (m?.modalities && !Array.isArray(m.modalities.input)) {
          fail(`${name}: 模型「${slot}」的 modalities.input 必须是数组（config 形状）`)
        }
        if (m?.toolcall !== undefined) warn(`${name}: 模型「${slot}」用了 toolcall；config 形状是 tool_call`)
      }
    }

    // ② auth
    const auth = hooks.auth
    if (auth.provider !== id) fail(`${name}: auth.provider (${auth.provider}) 必须等于 provider.id (${id})`)
    if (typeof auth.loader !== "function") fail(`${name}: auth.loader 必须是函数`)
    if (typeof auth.refresh !== "function") fail(`${name}: auth.refresh 必须是函数`)
    if (typeof auth.usage !== "function") warn(`${name}: 没有 auth.usage —— 卡片上不会有额度`)
    if (!Array.isArray(auth.methods) || !auth.methods.length) {
      fail(`${name}: auth.methods 必须是非空数组（没有登录方式就没法用）`)
    } else {
      for (const [i, m] of auth.methods.entries()) {
        const at = `${name}.auth.methods[${i}]`
        if (!m?.label) fail(`${at} 缺 label`)
        if (!["oauth", "api"].includes(m?.type)) fail(`${at} 的 type 必须是 "oauth" 或 "api"`)
        if (typeof m?.authorize !== "function") {
          fail(`${at} 缺 authorize()`)
          continue
        }
        // authorize must return promptly: it is allowed to build a URL, not to wait.
        const started = Date.now()
        let result
        try {
          result = await Promise.race([
            Promise.resolve(m.authorize()),
            new Promise((_, reject) => setTimeout(() => reject(new Error("authorize() 超过 1.5 秒没有返回")), 1500)),
          ])
        } catch (err) {
          fail(`${at}.authorize() 抛错/超时：${err?.message ?? err}`)
          continue
        }
        const ms = Date.now() - started
        if (ms > 300) warn(`${at}.authorize() 用了 ${ms}ms —— 网络请求应挪进 callback()`)
        if (!result || typeof result !== "object") fail(`${at}.authorize() 必须返回对象`)
        else if (typeof result.callback !== "function") warn(`${at}.authorize() 没有 callback()（api 类型可能不需要）`)
      }
    }

    // ③ provider models hook
    if (typeof hooks.provider.models !== "function") fail(`${name}: provider.models 必须是函数`)
    if (hooks.provider.id !== id) fail(`${name}: provider.id (${hooks.provider.id}) 必须等于 provider 声明 (${id})`)
  }

  // ── registry-entry.json ────────────────────────────────────────────────────
  const regPath = join(root, "registry-entry.json")
  if (existsSync(regPath)) {
    const reg = JSON.parse(readFileSync(regPath, "utf8"))
    const declared = new Set(reg.providers ?? [])
    for (const id of seenProviders.keys()) if (!declared.has(id)) fail(`registry-entry.json 缺 provider "${id}"`)
    for (const id of declared) if (!seenProviders.has(id)) fail(`registry-entry.json 多写了 provider "${id}"（没有插件声明它）`)
    if (reg.package !== pkg.name) fail(`registry-entry.json 的 package (${reg.package}) 与 package.json (${pkg.name}) 不一致`)
  } else {
    warn("缺 registry-entry.json（可选的商店元数据）")
  }
}

// ── source hygiene ───────────────────────────────────────────────────────────
const STUBS = [/\bTODO\b/, /\bFIXME\b/, /not implemented yet/i, /placeholder implementation/i]
walk(join(root, "src")).forEach((file) => {
  const text = readFileSync(file, "utf8")
  STUBS.forEach((re) => {
    if (re.test(text)) warn(`${relative(root, file)} 含占位标记（${re.source}）`)
  })
  if (/console\.log\(/.test(text)) warn(`${relative(root, file)} 用了 console.log —— 宿主日志里会混进插件调试输出`)
})

function walk(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) walk(p, out)
    else if (name.endsWith(".mjs")) out.push(p)
  }
  return out
}

// ── report ───────────────────────────────────────────────────────────────────
for (const w of warnings) console.warn(`! ${w}`)
if (failures.length) {
  for (const f of failures) console.error(`✗ ${f}`)
  console.error(`\n${failures.length} 处不合规`)
  process.exit(1)
}
console.log(`✓ 形状检查通过（${warnings.length} 条提醒）`)
// `authorize()` may legitimately leave a listener or a timer behind (an OAuth
// flow waiting for a browser). The check is done; do not wait for them.
process.exit(0)
