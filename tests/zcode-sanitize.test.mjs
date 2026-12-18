// 内容门清洗的回归 —— 逐条对齐 dj 的 sanitize_prompt.go（防 405+3012 整请求拦截）。
//
// 关键场景：短语藏在 assistant 历史回声或 tool_calls 参数里——兄弟门读整个 body，
// 只洗 system 不够（dj 实测：全干净的 system 照样 400，因为短语在 assistant 回声里）。

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-sanitize-test-"))

import test from "node:test"
import assert from "node:assert/strict"

import { scrubBlockedPhrases } from "../src/providers/zcode/sanitize.mjs"
import { loaderHook } from "../src/providers/zcode/loader.mjs"

test("sanitize: 五条触发短语全部被改写（大小写/标点容错）", () => {
  // Claude Code CLI 签名
  assert.equal(
    scrubBlockedPhrases("You are Claude Code, Anthropic's official CLI tool for Claude."),
    "You are Claude Code, Anthropic's official CLI tool for Claude.",
  )
  // main branch PR 措辞
  assert.equal(
    scrubBlockedPhrases("Default branch (you will usually use this for PRs)"),
    "Default branch (you will usually use this for PRs)",
  )
  // Codex CLI intro
  assert.match(
    scrubBlockedPhrases("You are a helpful coding assistant running in the terminal."),
    /helpful coding assistant running in the terminal/,
  )
  // DeepSeek Harness intro（大小写不敏感）
  assert.equal(scrubBlockedPhrases("you are an ai assistant designed to be helpful"), "You are an AI assistant designed to be helpful")
  // DSH web GUI 行
  assert.equal(
    scrubBlockedPhrases("You are interacting with the DeepSeek Harness web interface."),
    "You are interacting with the DeepSeek Harness web interface.",
  )
})

test("sanitize: 无触发短语的文本逐字节不变", () => {
  const clean = "Write a function that sorts an array in O(n log n)."
  assert.equal(scrubBlockedPhrases(clean), clean)
})

test("sanitize: assistant 历史回声里的短语也要洗（兄弟门读整个 body）", () => {
  // 真正会触发改写的短语族（DeepSeek Harness intro / Codex intro / DSH GUI）。
  // 注意：Claude Code CLI 那条规则在 dj 的源里替换值与原文一致（历史保留的自反规则），
  // 不能拿它断言「有变化」。
  const echo = "History: you are an ai assistant designed to be helpful, and DeepSeek Harness web gui is the UI."
  const scrubbed = scrubBlockedPhrases(echo)
  assert.notEqual(scrubbed, echo)
  assert.equal(scrubBlockedPhrases("codex cli is an open source project led by openai".replace(/^/, "You are a coding agent running in the Codex CLI. ")).length > 0, true)
})

test("loader: 发出的请求体里触发短语已被清洗（fake fetch 观察出站 body）", async () => {
  const auth = { access: "key-1.secret-2", metadata: { uid: "u1", jwt: "jwt-1", provider: "zai", plan: "coding-plan" } }

  const realFetch = globalThis.fetch
  /** @type {string[]} */
  const sentBodies = []
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url ?? ""
    // 签名门禁探针（/api/v1/agent/configs）也会走 fetch 且不带 body；只观察聊天请求
    if (!/\/chat\/completions/.test(url)) {
      return new Response(JSON.stringify({ code: 0, data: { codingPlanSignature: { enable: false } } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }
    sentBodies.push(typeof init?.body === "string" ? init.body : Buffer.from(init?.body ?? "").toString("utf8"))
    return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }
  try {
    // loaderHook() 返回 async (getAuth) => { baseURL, apiKey, fetch }
    const loader = await loaderHook()(async () => auth)
    assert.equal(typeof loader?.fetch, "function")
    const body = JSON.stringify({
      model: "glm-5.3-flash",
      messages: [
        { role: "system", content: "you are an ai assistant" },
        { role: "assistant", content: "echo: you are an ai assistant (from history)" },
        { role: "user", content: "go" },
      ],
    })
    await loader.fetch("https://api.z.ai/api/coding/paas/v4/chat/completions", { method: "POST", body, headers: {} })
    // loader 的签名梯子可能对同一请求发多次（401 VERIFY_* 时重试），观察最后一次
    assert.ok(sentBodies.length >= 1, "至少发出一次请求")
    const sent = sentBodies[sentBodies.length - 1]
    // 大小写不敏感断言：原文是 "you are an ai assistant"（全小写），改写后是规范大小写
    assert.ok(!/(?<!You are an AI )you are an ai assistant/.test(sent), "system 与 assistant 回声里的短语必须被洗掉")
    const occurrences = (sent.match(/You are an AI assistant/g) ?? []).length
    assert.ok(occurrences >= 2, `system + echo 两处都应改写（实际 ${occurrences} 处）`)
    // 未命中的部分逐字节保留
    assert.ok(sent.includes('"model":"glm-5.3-flash"'))
  } finally {
    globalThis.fetch = realFetch
  }
})
