// Real-account functional matrix through the plugin's own loader (the way
// magpie calls it) against the migrated v5 path. Mirrors the Phase-1 suite:
// text / reasoning / multi-turn / tool call + tool result / streaming usage /
// cancel / errors / empty prompt. Writes JSON evidence.
//
// Usage: node scripts/probe-v5-functional.mjs [solo|cn]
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
      source: "official:trae-cn (same person, CN-family token, shape-adapted)",
      auth: {
        access: e.access, refresh: e.refresh, expires: e.expires, accountId: e.accountId, uid: e.uid,
        metadata: { uid: e.uid, nickname: e.accountId, variant: "cn", domain: "trae.cn", deviceId: e.deviceId, machineId: e.machineId },
      },
    }
  }
  throw new Error(`no ${variant} account`)
}

function parseOpenAiSse(text) {
  const out = { content: "", reasoning: "", toolCalls: [], finish: "", usage: null }
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data:") || line.includes("[DONE]")) continue
    let j; try { j = JSON.parse(line.slice(5).trim()) } catch { continue }
    if (j.usage) out.usage = j.usage
    const ch = j.choices?.[0]
    if (!ch) continue
    if (ch.finish_reason) out.finish = ch.finish_reason
    const d = ch.delta ?? {}
    if (d.content) out.content += d.content
    if (d.reasoning_content) out.reasoning += d.reasoning_content
    if (Array.isArray(d.tool_calls)) {
      for (const tc of d.tool_calls) {
        const i = tc.index ?? 0
        const c = out.toolCalls[i] ?? { id: "", type: "function", function: { name: "", arguments: "" } }
        if (tc.id) c.id = tc.id
        if (tc.function?.name) c.function.name += tc.function.name
        if (tc.function?.arguments) c.function.arguments += tc.function.arguments
        out.toolCalls[i] = c
      }
    }
  }
  out.toolCalls = out.toolCalls.filter((c) => c && c.function?.name)
  return out
}

const { source, auth } = loadAuth()
const loader = await loaderHook()(async () => auth)
const chat = (body, signal) =>
  loader.fetch(`${loader.baseURL}/chat/completions`, { method: "POST", body: JSON.stringify(body), signal })

const nonce = "海" + Math.random().toString(36).slice(2, 7)
const out = { at: new Date().toISOString(), variant, account: source, nonce, cases: {} }

// 1. plain text stream
{
  const res = await chat({ model: "glm-5.2", stream: true, messages: [{ role: "user", content: `只回复这个词：${nonce}` }] })
  const s = parseOpenAiSse(await res.text())
  out.cases.text_stream = { status: res.status, content: s.content.slice(0, 120), matchesNonce: s.content.includes(nonce), finish: s.finish, hasUsage: Boolean(s.usage) }
  console.log(`[text_stream] status=${res.status} nonceEcho=${out.cases.text_stream.matchesNonce} finish=${s.finish}`)
}

// 2. non-stream once
{
  const res = await chat({ model: "glm-5.2", messages: [{ role: "user", content: "只回复两个字：明白" }] })
  const j = await res.json()
  out.cases.text_once = { status: res.status, object: j.object, content: String(j.choices?.[0]?.message?.content ?? "").slice(0, 80), finish: j.choices?.[0]?.finish_reason, usage: j.usage ?? null }
  console.log(`[text_once] status=${res.status} object=${j.object} content=${JSON.stringify(out.cases.text_once.content.slice(0, 40))}`)
}

// 3. reasoning
{
  const res = await chat({ model: "glm-5.2", stream: true, reasoning_effort: "high", messages: [{ role: "user", content: "17*23 等于多少？先想再答，只给数字。" }] })
  const s = parseOpenAiSse(await res.text())
  out.cases.reasoning = { status: res.status, reasoningChars: s.reasoning.length, content: s.content.slice(0, 60), correct391: s.content.includes("391") }
  console.log(`[reasoning] status=${res.status} reasoningChars=${s.reasoning.length} answer=${JSON.stringify(s.content.slice(0, 40))}`)
}

// 4. multi-turn context
{
  const res = await chat({
    model: "glm-5.2", stream: true,
    messages: [
      { role: "user", content: "我的暗号是紫色香蕉。只回复：记住" },
      { role: "assistant", content: "记住" },
      { role: "user", content: "我的暗号是什么？只回答暗号。" },
    ],
  })
  const s = parseOpenAiSse(await res.text())
  out.cases.multi_turn = { status: res.status, content: s.content.slice(0, 60), answeredBanana: s.content.includes("紫色香蕉") }
  console.log(`[multi_turn] status=${res.status} answered=${out.cases.multi_turn.answeredBanana} content=${JSON.stringify(s.content.slice(0, 30))}`)
}

// 5. tool call + tool result follow-up
{
  const TOOLS = [{ type: "function", function: { name: "get_weather", description: "Get weather for a city", parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } } }]
  const ask = "北京天气如何？用 get_weather 工具查一下再回答。"
  const res = await chat({ model: "glm-5.2", stream: true, tools: TOOLS, messages: [{ role: "user", content: ask }] })
  const s1 = parseOpenAiSse(await res.text())
  out.cases.tool_call = { status: res.status, finish: s1.finish, toolCalls: s1.toolCalls }
  console.log(`[tool_call] status=${res.status} finish=${s1.finish} calls=${s1.toolCalls.map((c) => c.function.name).join(",")}`)
  if (s1.toolCalls.length) {
    const call = s1.toolCalls[0]
    const res2 = await chat({
      model: "glm-5.2", stream: true, tools: TOOLS,
      messages: [
        { role: "user", content: ask },
        { role: "assistant", content: "", tool_calls: [{ id: call.id, type: "function", function: { name: call.function.name, arguments: call.function.arguments } }] },
        { role: "tool", tool_call_id: call.id, content: JSON.stringify({ city: "北京", weather: "晴", temp_c: 3 }) },
      ],
    })
    const s2 = parseOpenAiSse(await res2.text())
    out.cases.tool_result = { status: res2.status, finish: s2.finish, content: s2.content.slice(0, 120), mentionsSunny: /晴|sunny|3℃|3°/.test(s2.content) }
    console.log(`[tool_result] status=${res2.status} finish=${s2.finish} mentions=${out.cases.tool_result.mentionsSunny} content=${JSON.stringify(s2.content.slice(0, 60))}`)
  }
}

// 6. streaming usage present?
{
  const res = await chat({ model: "glm-5.2", stream: true, messages: [{ role: "user", content: "只回复：好" }] })
  const s = parseOpenAiSse(await res.text())
  out.cases.usage_stream = { status: res.status, usage: s.usage ?? null }
  console.log(`[usage_stream] hasUsage=${Boolean(s.usage)} prompt=${s.usage?.prompt_tokens} completion=${s.usage?.completion_tokens}`)
}

// 7. cancel mid-stream
{
  const ac = new AbortController()
  const t0 = Date.now()
  let readOutcome = "completed"
  try {
    const res = await chat({ model: "glm-5.2", stream: true, messages: [{ role: "user", content: "从 1 数到 800，每个数字一行。" }] }, ac.signal)
    const reader = res.body.getReader()
    setTimeout(() => ac.abort(), 200)
    for (;;) {
      const { done } = await reader.read()
      if (done) break
    }
  } catch (err) {
    readOutcome = ac.signal.aborted ? "aborted" : `threw:${err?.name}`
  }
  out.cases.cancel = { aborted: ac.signal.aborted, readOutcome, ms: Date.now() - t0 }
  console.log(`[cancel] aborted=${ac.signal.aborted} read=${readOutcome} ms=${out.cases.cancel.ms}`)
}

// 8. errors: unknown model → model-level not-found; empty prompt → 400
{
  const res = await chat({ model: "no-such-model-xyz", stream: true, messages: [{ role: "user", content: "hi" }] })
  let body = {}; try { body = await res.json() } catch {}
  out.cases.bad_model = { status: res.status, error: body.error ?? body }
  console.log(`[bad_model] status=${res.status} code=${body.error?.code ?? body.code}`)
}
{
  const res = await chat({ model: "glm-5.2", stream: true, messages: [{ role: "user", content: "   " }] })
  let body = {}; try { body = await res.json() } catch {}
  out.cases.empty_prompt = { status: res.status, error: body.error ?? body }
  console.log(`[empty_prompt] status=${res.status} code=${body.error?.code}`)
}

writeFileSync(new URL(`./functional-${variant}-${Date.now()}.json`, OUT_DIR), JSON.stringify(out, null, 2), "utf-8")
console.log("saved", `functional-${variant}-*.json`)
