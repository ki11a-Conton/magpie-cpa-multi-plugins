// WorkBuddy 0.9.68 payload 新行为（2026-12）：
//   · onlyReasoning 模型的 reasoning_effort 默认值
//   · reasoning_content 回填（prompt cache）
//   · cache_retention 默认 long
//   · 历史 reasoning 折进 <thought> 改为 opt-in（默认关）
//   · 带横线 11-128 渠道风控的识别

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-wb-payload-"))

import test from "node:test"
import assert from "node:assert/strict"

import {
  prepareBody,
  applyOnlyReasoningEffortDefault,
  defaultEffortForModel,
  sanitizeSystemText,
} from "../src/providers/workbuddy/payload.mjs"
import { isChannelRiskControl, responseForUpstream } from "../src/providers/workbuddy/errors.mjs"

function envWith(obj, fn) {
  const prev = {}
  for (const k of Object.keys(obj)) {
    prev[k] = process.env[k]
    if (obj[k] === undefined) delete process.env[k]
    else process.env[k] = obj[k]
  }
  try {
    return fn()
  } finally {
    for (const k of Object.keys(prev)) {
      if (prev[k] === undefined) delete process.env[k]
      else process.env[k] = prev[k]
    }
  }
}

test("wb payload: onlyReasoning 模型不传 effort → 补目录默认值 high", () => {
  const obj = { model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }] }
  assert.equal(applyOnlyReasoningEffortDefault(obj), true)
  assert.equal(obj.reasoning_effort, "high")
  assert.equal(defaultEffortForModel("workbuddy-deepseek-v4.1-flash"), "high", "剥掉渠道前缀")
  assert.equal(defaultEffortForModel("glm-5.4"), "high")
  assert.equal(defaultEffortForModel("minimax-m3.1-flash"), "max")
  assert.equal(defaultEffortForModel("auto"), "", "不支持 effort 的 family 不补")
})

test("wb payload: 显式 none/off 尊重，显式 low 不覆盖，reasoning.effort 不补第二个", () => {
  const none = { model: "deepseek-v4.1-flash", reasoning_effort: "none" }
  assert.equal(applyOnlyReasoningEffortDefault(none), false)
  assert.equal(none.reasoning_effort, "none")

  const low = { model: "deepseek-v4.1-flash", reasoning_effort: "low" }
  assert.equal(applyOnlyReasoningEffortDefault(low), false)
  assert.equal(low.reasoning_effort, "low")

  const nested = { model: "deepseek-v4.1-flash", reasoning: { effort: "max" } }
  assert.equal(applyOnlyReasoningEffortDefault(nested), false)
  assert.equal(nested.reasoning_effort, undefined)
})

test("wb payload: WORKBUDDY_EFFORT_DEFAULT=off 关闭默认补 effort", () =>
  envWith({ WORKBUDDY_EFFORT_DEFAULT: "off" }, () => {
    const obj = { model: "deepseek-v4.1-flash" }
    assert.equal(applyOnlyReasoningEffortDefault(obj), false)
    assert.equal(obj.reasoning_effort, undefined)
  }))

test("wb payload: thinking 开启时给 assistant 回填字符串 reasoning_content（缺失 → 空串）", () => {
  const { json } = prepareBody(
    JSON.stringify({
      model: "deepseek-v4.1-flash",
      messages: [
        { role: "user", content: "q" },
        { role: "assistant", content: "a", reasoning: "rt" },
        { role: "assistant", content: "b" },
      ],
    }),
  )
  assert.equal(json.reasoning_effort, "high", "默认补的 effort 也应触发回填")
  assert.equal(json.messages[1].reasoning_content, "rt", "非空 reasoning 提升为 reasoning_content")
  assert.equal(json.messages[2].reasoning_content, "", "缺失时补空串（prompt cache 需要字段存在）")
})

test("wb payload: 没有 effort 的模型不回填 reasoning_content", () => {
  const { json } = prepareBody(
    JSON.stringify({
      model: "auto",
      messages: [
        { role: "user", content: "q" },
        { role: "assistant", content: "a" },
      ],
    }),
  )
  assert.equal(json.messages[1].reasoning_content, undefined)
})

test("wb payload: cache_retention 默认 long；可被调用方覆盖；环境变量切 short", () => {
  const a = prepareBody(JSON.stringify({ model: "auto", messages: [{ role: "user", content: "x" }] })).json
  assert.equal(a.cache_retention, "long")

  const b = prepareBody(
    JSON.stringify({ model: "auto", messages: [{ role: "user", content: "x" }], cache_retention: "short" }),
  ).json
  assert.equal(b.cache_retention, "short", "调用方显式值优先")

  envWith({ CODEBUDDY_DISABLE_PROMPT_CACHING_1H: "1" }, () => {
    const c = prepareBody(JSON.stringify({ model: "auto", messages: [{ role: "user", content: "x" }] })).json
    assert.equal(c.cache_retention, "short")
  })
})

test("wb payload: 历史 reasoning 折进 <thought> 默认关闭（官方 5.12.3 行为）", () => {
  const body = JSON.stringify({
    model: "auto",
    messages: [
      { role: "user", content: "q" },
      { role: "assistant", content: "a", reasoning_content: "old thought" },
    ],
  })
  const off = prepareBody(body).json
  assert.doesNotMatch(String(off.messages[1].content), /<thought>/, "默认不折进 content")
  assert.equal(off.messages[1].reasoning_content, "old thought", "历史推理保持字段原形")

  envWith({ WORKBUDDY_INLINE_REASONING: "1" }, () => {
    const on = prepareBody(body).json
    assert.match(String(on.messages[1].content), /<thought>/)
  })
})

test("wb errors: 带横线的 11-128 也识别为渠道风控（请求级 400）", () => {
  const text = JSON.stringify({ code: "11-128", msg: "Illegal API invocation from an unapproved channel" })
  assert.equal(isChannelRiskControl(400, text), true)
  const res = responseForUpstream(400, text, { model: "glm-5.4" })
  assert.equal(res.status, 400)
})

test("wb sanitize: 11-18 累积规则三处措辞（@ 路径 / workspace root / harness 名）", () => {
  const src =
    "Tokens prefixed with @ are paths the user explicitly referenced. Relative paths resolve from the workspace root. " +
    "You are an AI agent powered by DeepSeek Harness. Powered by DeepSeek Harness."
  const out = sanitizeSystemText(src)
  assert.match(out, /Tokens starting with an at-sign/)
  assert.match(out, /Relative paths are resolved against the project root/)
  assert.doesNotMatch(out, /\{\{DeepSeek Harness\}\}/, "裸 harness 名也应被替换")
  assert.match(out, /the harness/)
  assert.match(out, /You are an AI assistant/)
})
