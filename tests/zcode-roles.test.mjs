// role 归一的回归测试 —— 逐条对齐 dj 的 zcode_role_normalize_test.go（zcode 0.3.1）。
//
// 背景：GLM 对 "role 信息" 校验严格，只认 system/user/assistant/tool。
// `developer`（OpenAI 对 system 的新别名）和孤儿 tool 轮会让上游回 400 code 1214
// "Incorrect role information"。这套归一在请求发出前挡住这两个来源。

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-roles-test-"))

import test from "node:test"
import assert from "node:assert/strict"

import { normalizeRoles, normalizeRequestBody } from "../src/providers/zcode/roles.mjs"

test("roles: developer 映射成 system（OpenAI 兼容路径）", () => {
  const { messages, changed } = normalizeRoles([
    { role: "developer", content: "You are helpful." },
    { role: "user", content: "hi" },
  ])
  assert.equal(changed, true)
  assert.equal(messages[0].role, "system")
  assert.equal(messages[0].content, "You are helpful.")
  assert.equal(messages[1].role, "user", "user role 不能被动")
})

test("roles: 合法角色一个都不该动", () => {
  const input = [
    { role: "system", content: "s" },
    { role: "user", content: "u" },
    { role: "assistant", content: "a" },
    { role: "tool", tool_call_id: "c1", content: "r" },
  ]
  const { messages, changed } = normalizeRoles(input)
  assert.equal(changed, false, "合法角色不该触发重写")
  assert.equal(messages, input, "未改变时必须原引用返回（序列化字节不变）")
})

test("roles: 无 tool_call_id 的孤儿 tool 退化成 user", () => {
  const { messages, changed } = normalizeRoles([
    { role: "user", content: "u" },
    { role: "tool", content: "orphan" },
    { role: "user", content: "x" },
  ])
  assert.equal(changed, true)
  assert.equal(messages[1].role, "user")
})

test("roles: 空 role / 未知 role 归一成 user", () => {
  const { messages, changed } = normalizeRoles([
    { role: "", content: "x" },
    { role: "function", content: "y" },
  ])
  assert.equal(changed, true)
  assert.equal(messages[0].role, "user")
  assert.equal(messages[1].role, "user")
})

test("roles: 大小写不敏感（Developer 改写；SYSTEM 是合法角色的字面变体，保留原样）", () => {
  // `Developer` 落进 developer 分支 → system
  const a = normalizeRoles([{ role: "Developer", content: "d" }])
  assert.equal(a.changed, true)
  assert.equal(a.messages[0].role, "system")
  // ` SYSTEM ` 在 ToLower(TrimSpace) 后命中合法 system 分支 → 原样保留（与 dj 的 Go switch 一致）
  const b = normalizeRoles([{ role: " SYSTEM ", content: "s" }])
  assert.equal(b.changed, false)
  assert.equal(b.messages[0].role, " SYSTEM ")
})

test("roles: 大写 TOOL（合法角色的字面变体）保留原样", () => {
  const { messages, changed } = normalizeRoles([{ role: "TOOL", tool_call_id: "c1", content: "r" }])
  assert.equal(changed, false, "TOOL 在 ToLower 后命中合法 tool 分支，原样保留")
  assert.equal(messages[0].role, "TOOL")
})

test("roles: 带合法 tool_call_id 的 tool 轮保留", () => {
  const { messages, changed } = normalizeRoles([
    { role: "tool", tool_call_id: "call-1", content: "result" },
  ])
  assert.equal(changed, false)
  assert.equal(messages[0].role, "tool")
})

test("body: 归一命中时重写 messages，其余字段保持", () => {
  const original = JSON.stringify({
    model: "glm-5.3-flash",
    stream: true,
    temperature: 0.7,
    messages: [
      { role: "developer", content: "be terse" },
      { role: "user", content: "hi" },
    ],
  })
  const { body, changed } = normalizeRequestBody(original)
  assert.equal(changed, true)
  const parsed = JSON.parse(body)
  assert.equal(parsed.messages[0].role, "system")
  assert.equal(parsed.model, "glm-5.3-flash", "其余字段不动")
  assert.equal(parsed.stream, true)
  assert.equal(parsed.temperature, 0.7)
})

test("body: 未命中时原样返回（字节不变，不做无谓的序列化）", () => {
  const original = JSON.stringify({
    model: "glm-5.3-flash",
    messages: [
      { role: "system", content: "s" },
      { role: "user", content: "u" },
    ],
  })
  const { body, changed } = normalizeRequestBody(original)
  assert.equal(changed, false)
  assert.equal(body, original, "字节必须完全一致")
})

test("body: 非法 JSON / 无 messages / 空 messages 不动", () => {
  assert.equal(normalizeRequestBody("not json").changed, false)
  assert.equal(normalizeRequestBody(JSON.stringify({ model: "m" })).changed, false)
  assert.equal(normalizeRequestBody(JSON.stringify({ messages: [] })).changed, false)
  assert.equal(normalizeRequestBody(undefined).changed, false)
})

test("body: bytes 输入返回 bytes 输出", () => {
  const original = Buffer.from(
    JSON.stringify({ model: "m", messages: [{ role: "developer", content: "d" }] }),
    "utf8",
  )
  const { body, changed } = normalizeRequestBody(new Uint8Array(original))
  assert.equal(changed, true)
  assert.ok(body instanceof Uint8Array, "bytes 进 bytes 出")
  const parsed = JSON.parse(Buffer.from(body).toString("utf8"))
  assert.equal(parsed.messages[0].role, "system")
})
