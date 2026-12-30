// Real-request check of the MIGRATED path: drive the plugin's own loaderHook
// (what magpie calls) against the live Trae endpoint with real accounts.
// Covers: streaming/non-stream SSE, reasoning, tools, cancel, Intl untouched.
// (The full acceptance matrix — text/reasoning/multi-turn/tool+result/usage —
// lives in scripts/probe-v5-functional.mjs.)
//
// Usage: node scripts/probe-v5-plugin-path.mjs [solo|cn]
import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { loaderHook } from "../src/providers/trae/loader.mjs"

const AUTH_FILE = process.env.MAGPIE_PLUGIN_AUTH || join(homedir(), ".config", "magpie", "plugin-auth.json")
const OUT_DIR = new URL("../.tmp/probe/", import.meta.url)
mkdirSync(OUT_DIR, { recursive: true })
const variant = process.argv[2] ?? "solo"

function loadAuth() {
  const raw = JSON.parse(readFileSync(AUTH_FILE, "utf-8"))
  for (const k of Object.keys(raw)) {
    if ((k === "cpa-trae" || k.startsWith("cpa-trae#")) && String(raw[k]?.metadata?.variant) === variant) {
      return { source: `cpa:${k}`, auth: raw[k] }
    }
  }
  if (variant === "cn" && raw["trae-cn"]?.access) {
    const e = raw["trae-cn"]
    return {
      source: "official:trae-cn (shape-adapted)",
      auth: {
        access: e.access, refresh: e.refresh, expires: e.expires, accountId: e.accountId, uid: e.uid,
        metadata: { uid: e.uid, nickname: e.accountId, variant: "cn", domain: "trae.cn", deviceId: e.deviceId, machineId: e.machineId },
      },
    }
  }
  throw new Error(`no ${variant} account`)
}

const { source, auth } = loadAuth()
const loader = await loaderHook()(async () => auth)
const chat = (body, signal) =>
  loader.fetch(`${loader.baseURL}/chat/completions`, { method: "POST", body: JSON.stringify(body), signal })

const out = {
  at: new Date().toISOString(),
  variant,
  account: source,
  accountId: auth?.accountId,
  endpoint: "api/agent/v5/generate (asserted via v5Send; loader.baseURL is legacy display only)",
}

// 1. streaming via the plugin path
{
  const t0 = Date.now()
  const res = await chat({ model: "glm-5.2", stream: true, messages: [{ role: "user", content: "只回复两个字：收到" }] })
  const text = await res.text()
  const content = [...text.matchAll(/"content":"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]).join("")
  out.stream = {
    status: res.status, ct: res.headers.get("content-type"), ms: Date.now() - t0,
    chunks: (text.match(/data: \{/g) ?? []).length,
    contentSample: content.slice(0, 160),
    hasDone: text.includes("data: [DONE]"),
  }
  console.log(`[stream] HTTP ${res.status} chunks=${out.stream.chunks} content="${out.stream.contentSample.slice(0, 80)}"`)
}

// 2. non-stream via the plugin path
{
  const t0 = Date.now()
  const res = await chat({ model: "glm-5.2", messages: [{ role: "user", content: "只回复两个字：明白" }] })
  const ct = res.headers.get("content-type") ?? ""
  let body
  try { body = await res.json() } catch { body = null }
  out.once = {
    status: res.status, ct, ms: Date.now() - t0,
    object: body?.object,
    contentSample: String(body?.choices?.[0]?.message?.content ?? "").slice(0, 160),
    finish: body?.choices?.[0]?.finish_reason,
    usage: body?.usage ?? null,
  }
  console.log(`[once] HTTP ${res.status} object=${out.once.object} content="${out.once.contentSample.slice(0, 80)}" usage=${JSON.stringify(out.once.usage)}`)
}

// 3. reasoning field survives the conversion (reasoning_content)
{
  const res = await chat({ model: "glm-5.2", stream: true, messages: [{ role: "user", content: "17*23 等于多少？先想再答。" }] })
  const text = await res.text()
  const reasoning = [...text.matchAll(/"reasoning_content":"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]).join("")
  out.reasoning = { status: res.status, chars: reasoning.length, sample: reasoning.slice(0, 120) }
  console.log(`[reasoning] HTTP ${res.status} reasoning chars=${reasoning.length}`)
}

// 4. tools declared → v5 capabilities go on the wire; response converts
{
  const res = await chat({
    model: "glm-5.2", stream: true,
    tools: [{ type: "function", function: { name: "get_weather", parameters: { type: "object", properties: { city: { type: "string" } } } } }],
    messages: [{ role: "user", content: "北京天气如何？必须用 get_weather 工具。" }],
  })
  const text = await res.text()
  out.tools = {
    status: res.status,
    sawToolCall: /"tool_calls"/.test(text),
    contentSample: [...text.matchAll(/"content":"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]).join("").slice(0, 120),
  }
  console.log(`[tools] HTTP ${res.status} tool_calls=${out.tools.sawToolCall}`)
}

// 5. cancel mid-stream — the loader honours the signal (v5 stop is best-effort)
{
  const ac = new AbortController()
  const t0 = Date.now()
  let outcome = "completed"
  try {
    const res = await chat({ model: "glm-5.2", stream: true, messages: [{ role: "user", content: "从 1 数到 500" }] }, ac.signal)
    const reader = res.body.getReader()
    setTimeout(() => ac.abort(), 150)
    for (;;) {
      const { done } = await reader.read()
      if (done) break
    }
  } catch (err) {
    outcome = ac.signal.aborted ? "aborted" : `threw:${err?.name ?? err}`
  }
  out.cancel = { outcome, aborted: ac.signal.aborted, ms: Date.now() - t0 }
  console.log(`[cancel] outcome=${outcome} aborted=${ac.signal.aborted}`)
}

// 6. intl account untouched: same loader shape, intl model → chat_sessions path still works (nonce control done separately)
{
  const raw = JSON.parse(readFileSync(AUTH_FILE, "utf-8"))
  const intl = Object.values(raw).find((e) => String(e?.metadata?.variant) === "intl" && e?.access)
  if (intl) {
    const l = await loaderHook()(async () => intl)
    const r = await l.fetch(`${l.baseURL}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "gpt-5.2-intl", stream: true, messages: [{ role: "user", content: "hi" }] }),
    })
    out.intl = { status: r.status, ct: r.headers.get("content-type") }
    await r.body?.cancel?.().catch?.(() => {})
    console.log(`[intl] HTTP ${r.status} ct=${out.intl.ct}`)
  }
}

writeFileSync(new URL(`./migrated-${variant}-${Date.now()}.json`, OUT_DIR), JSON.stringify(out, null, 2), "utf-8")
console.log("saved", `migrated-${variant}-*.json`)
