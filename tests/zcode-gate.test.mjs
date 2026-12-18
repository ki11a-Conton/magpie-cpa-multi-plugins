// 软版本门 / 空确认包的回归 —— 对齐 dj 的 gate_ack_test.go（zcode 0.4.0）。
//
// 背景：官方客户端 4.0.0（11-23）之后，网关对旧版号的请求回 HTTP 200 +
// {"code":0,"msg":""}（无 content / 无 usage）。HTTP 200 看起来是成功，宿主不会
// 重试，客户端只看到空回答 —— 必须在插件层识别成错误。

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-gate-test-"))

import test from "node:test"
import assert from "node:assert/strict"

import { classifyGateAck } from "../src/providers/zcode/gate.mjs"
import { ZCODE_APP_VERSION } from "../src/providers/zcode/context.mjs"

const jsonRes = (body, status = 200) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })

test("gate: 版本号必须是 4.2.1（官方 4.2.1 当前版）", () => {
  assert.equal(ZCODE_APP_VERSION, "4.2.1")
})

test("gate: 空确认包（code=0 无 content）被识别成 empty", async () => {
  const res = jsonRes({ code: 0, msg: "", logid: "20261128044406e2c48aa958f75f5777ec" })
  const gate = await classifyGateAck(res)
  assert.ok(gate, "空确认包必须被识别")
  assert.equal(gate.kind, "empty")
})

test("gate: code!=0 是 reject，且带出业务码", async () => {
  for (const [code, msg] of [
    [1005, "exceed quota limit"],
    [3006, "model not allowed"],
    [3012, "账号或者网络环境存在异常"],
  ]) {
    const res = jsonRes({ code, msg })
    const gate = await classifyGateAck(res)
    assert.ok(gate, `code ${code} 必须被识别`)
    assert.equal(gate.kind, "reject")
    assert.equal(gate.code, code)
    assert.equal(gate.msg, msg)
  }
})

test("gate: 真正的补全响应（有 choices）原样放行", async () => {
  const res = jsonRes({ id: "chatcmpl-1", choices: [{ index: 0, message: { role: "assistant", content: "OK" } }] })
  assert.equal(await classifyGateAck(res), null)
})

test("gate: 流式响应（text/event-stream）完全不动，直接放行", async () => {
  const res = new Response("data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\ndata: [DONE]\n\n", {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  })
  assert.equal(await classifyGateAck(res), null)
  // 关键：body 没被消费，调用方还能读
  assert.match(await res.text(), /data: \[DONE\]/)
})

test("gate: 检查不会吃掉原响应体（clone 语义）", async () => {
  const res = jsonRes({ code: 0, msg: "" })
  await classifyGateAck(res)
  // 原响应体仍可读 —— 不踩「读了流就只剩第一段」
  assert.match(await res.text(), /"code":0/)
})

test("gate: 非 200 响应不归这里管", async () => {
  const res = jsonRes({ code: 0, msg: "" }, 500)
  assert.equal(await classifyGateAck(res), null)
})

test("gate: 无 code 字段的 200 放行（交给正常路径）", async () => {
  const res = jsonRes({ ok: true })
  assert.equal(await classifyGateAck(res), null)
})

test("gate: code=0 但带 data（别的合法形状）放行", async () => {
  const res = jsonRes({ code: 0, data: { something: 1 } })
  assert.equal(await classifyGateAck(res), null)
})

test("loader: 空确认包 → 503 可重试错误，而不是静默空回答", async () => {
  const { loaderHook } = await import("../src/providers/zcode/loader.mjs")
  const auth = { access: "key-1.secret-2", metadata: { uid: "u-gate", jwt: "j", provider: "zai", plan: "coding-plan" } }

  const realFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input?.url ?? ""
    if (!/\/chat\/completions/.test(url)) {
      return jsonRes({ code: 0, data: { codingPlanSignature: { enable: false } } })
    }
    return jsonRes({ code: 0, msg: "", logid: "20261128044406e2c48aa958f75f5777ec" })
  }
  try {
    const loader = await loaderHook()(async () => auth)
    const body = JSON.stringify({ model: "glm-5.3-flash", messages: [{ role: "user", content: "hi" }] })
    const res = await loader.fetch("https://api.z.ai/api/coding/paas/v4/chat/completions", {
      method: "POST",
      body,
      headers: {},
    })
    assert.equal(res.status, 503, "必须变成可重试的 503，而不是 200")
    assert.equal(res.headers.get("x-upstream-status"), "200", "原始状态码留在 X-Upstream-Status")
    const payload = JSON.parse(await res.text())
    assert.equal(payload.error.code, "zcode_empty_gate_ack")
    assert.match(payload.error.message, /空确认包/)
    assert.match(payload.error.message, /identity_version/)
  } finally {
    globalThis.fetch = realFetch
  }
})

test("loader: 网关业务码 1005 → 模型级 403（额度用尽，不是登出）", async () => {
  const { loaderHook } = await import("../src/providers/zcode/loader.mjs")
  const auth = { access: "key-1.secret-2", metadata: { uid: "u-quota", jwt: "j", provider: "zai", plan: "coding-plan" } }

  const realFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input?.url ?? ""
    if (!/\/chat\/completions/.test(url)) {
      return jsonRes({ code: 0, data: { codingPlanSignature: { enable: false } } })
    }
    return jsonRes({ code: 1005, msg: "exceed quota limit" })
  }
  try {
    const loader = await loaderHook()(async () => auth)
    const body = JSON.stringify({ model: "glm-5.4", messages: [{ role: "user", content: "hi" }] })
    const res = await loader.fetch("https://api.z.ai/api/coding/paas/v4/chat/completions", {
      method: "POST",
      body,
      headers: {},
    })
    assert.equal(res.status, 403, "额度用尽是模型级，不能变成 401 把账号标记掉")
    const payload = JSON.parse(await res.text())
    assert.equal(payload.error.type, "model_error")
    assert.match(payload.error.message, /额度用尽/)
  } finally {
    globalThis.fetch = realFetch
  }
})

test("loader: 真实补全响应原样返回（回归保护）", async () => {
  const { loaderHook } = await import("../src/providers/zcode/loader.mjs")
  const auth = { access: "key-1.secret-2", metadata: { uid: "u-ok", jwt: "j", provider: "zai", plan: "coding-plan" } }

  const realFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input?.url ?? ""
    if (!/\/chat\/completions/.test(url)) {
      return jsonRes({ code: 0, data: { codingPlanSignature: { enable: false } } })
    }
    return jsonRes({
      id: "chatcmpl-1",
      choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1073, completion_tokens: 23, total_tokens: 1096 },
    })
  }
  try {
    const loader = await loaderHook()(async () => auth)
    const body = JSON.stringify({ model: "glm-5.3-flash", messages: [{ role: "user", content: "hi" }] })
    const res = await loader.fetch("https://api.z.ai/api/coding/paas/v4/chat/completions", {
      method: "POST",
      body,
      headers: {},
    })
    assert.equal(res.status, 200)
    const payload = JSON.parse(await res.text())
    assert.equal(payload.choices[0].message.content, "OK")
    assert.equal(payload.usage.prompt_tokens, 1073)
  } finally {
    globalThis.fetch = realFetch
  }
})
