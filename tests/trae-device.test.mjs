// trae 设备形状修复：4011 用 15/64 派生设备重试一次，成功就记住。
//
// 背景（2026-12-18 实测）：Trae CN 的模型服务对 device 形状有要求——
// 15 位数字 device id + 64 位 hex machine id 给 200，旧的 16 位 + UUID 形状
// 回 HTTP 200 + 流内 code 4011「exceeded the rate limit」，同一账号官方 App 正常。
// 存量账号的 metadata 里是旧形状，插件在 4011 时按 uid 派生 15/64 重试一次并记盘。
// 2026-12-31 起 CN/SOLO 聊天走 v5/generate，设备形状语义不变，测试喂 v5 事件。

import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-trae-device-"))

import test from "node:test"
import assert from "node:assert/strict"

import { traePlugin } from "../src/providers/trae/index.mjs"
import { deriveCnDevice, deviceShapeOk, rememberedDevice } from "../src/providers/trae/device.mjs"

/** 旧形状凭证（16 位数字 + UUID），正是线上那批账号的样子。 */
const OLD_AUTH = {
  access: "AT-old",
  refresh: "RT-old",
  expires: 0,
  metadata: {
    uid: "uid-device-1",
    variant: "cn",
    domain: "trae.cn",
    apiHost: "https://api.trae.cn",
    deviceId: "1234567890123456",
    machineId: "bf0ba6c6-ab58-44de-b850-13d09e9b277b",
  },
}

const RATE_4011 = 'event:error\ndata:{"code":4011,"message":"We\'re sorry, your requests have exceeded the rate limit. Please wait and try again later.","extra":null}\n\n'
// v5 的正文形态：output_text_delta 增量 + request_completion 收束
// （v5ToSolo 把它回写成 v3 SOLO 的 output/done 事件，见 solosse.mjs）
const OK_SSE =
  'event:context_config\ndata:{"context_id":"ctx-x"}\n\n' +
  'event:output_text_delta\ndata:{"delta":"OK"}\n\n' +
  'event:request_completion\ndata:{"status":"completed","finish_reason":"stop"}\n\n'

function installFetch(handler) {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    const call = { url, init: init ?? {}, headers: (init?.headers ?? {}) }
    calls.push(call)
    return handler(call, calls.length)
  }
  return { calls, restore: () => (globalThis.fetch = original) }
}

async function chat(auth, body = { model: "glm-5.2", messages: [{ role: "user", content: "hi" }], stream: false }) {
  const hooks = await traePlugin()({})
  const loader = await hooks.auth.loader(async () => auth)
  return loader.fetch(`${loader.baseURL}/chat/completions`, { method: "POST", body: JSON.stringify(body) })
}

test("trae device: deriveCnDevice 是 15 位数字 + 64 hex，且同种子稳定", () => {
  const a = deriveCnDevice("uid-1")
  const b = deriveCnDevice("uid-1")
  const c = deriveCnDevice("uid-2")
  assert.match(a.deviceId, /^\d{15}$/)
  assert.match(a.machineId, /^[0-9a-f]{64}$/)
  assert.deepEqual(a, b, "同一种子必须完全一致（进程重启也不漂移）")
  assert.notDeepEqual(a, c, "不同账号必须是不同设备")
})

test("trae device: 形状判定按谱系分开（CN 15/64，Intl 19/32）", () => {
  assert.equal(deviceShapeOk("cn", "123456789012345", "a".repeat(64)), true)
  assert.equal(deviceShapeOk("cn", "1234567890123456", "a".repeat(64)), false, "16 位不是 CN 形状")
  assert.equal(deviceShapeOk("cn", "123456789012345", "bf0ba6c6-ab58-44de-b850-13d09e9b277b"), false, "UUID 不是 64 hex")
  assert.equal(deviceShapeOk("intl", "1".repeat(19), "a".repeat(32)), true)
  assert.equal(deviceShapeOk("intl", "1".repeat(15), "a".repeat(64)), false)
})

test("trae device: 旧形状收到 4011 → 派生 15/64 重试成功，并把设备记盘", async () => {
  const fake = installFetch(({ headers }) => {
    const deviceId = String(headers["x-device-id"] ?? "")
    // 旧形状（16 位）被拒；15/64 形状成功
    if (!/^\d{15}$/.test(deviceId)) {
      return new Response(RATE_4011, { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    return new Response(OK_SSE, { status: 200, headers: { "content-type": "text/event-stream" } })
  })
  try {
    const res = await chat(OLD_AUTH)
    assert.equal(res.status, 200, "修复后应当是正常 200")
    const text = await res.text()
    assert.match(text, /"content":"OK"/, "非流式聚合里应当有正文")
    assert.equal(fake.calls.length, 2, "一次原设备 + 一次派生设备")

    const second = fake.calls[1]
    const expected = deriveCnDevice(OLD_AUTH.metadata.uid)
    assert.equal(second.headers["x-device-id"], expected.deviceId)
    assert.equal(second.headers["x-machine-id"], expected.machineId)

    const remembered = rememberedDevice(OLD_AUTH)
    assert.ok(remembered, "成功设备要落盘")
    assert.equal(remembered.deviceId, expected.deviceId)
    assert.equal(remembered.blocked, false)
  } finally {
    fake.restore()
  }
})

test("trae device: 记住设备后，下一次聊天直接用 15/64，不再多打一次上游", async () => {
  const fake = installFetch(() => new Response(OK_SSE, { status: 200, headers: { "content-type": "text/event-stream" } }))
  try {
    const res = await chat(OLD_AUTH)
    assert.equal(res.status, 200)
    assert.equal(fake.calls.length, 1, "记盘后不该再试旧形状")
    assert.match(String(fake.calls[0].headers["x-device-id"]), /^\d{15}$/)
  } finally {
    fake.restore()
  }
})

test("trae device: 派生设备也被拒 → 记成 blocked，之后不再为这个账号多打一次", async () => {
  const auth = { ...OLD_AUTH, metadata: { ...OLD_AUTH.metadata, uid: "uid-device-blocked" } }
  const fake = installFetch(() => new Response(RATE_4011, { status: 200, headers: { "content-type": "text/event-stream" } }))
  try {
    const first = await chat(auth)
    assert.equal(first.status, 429, "两次都被拒 → 429")
    assert.equal((await first.json()).error.code, "rate_limited")
    assert.equal(fake.calls.length, 2, "原设备 + 派生设备")
    assert.equal(rememberedDevice(auth)?.blocked, true)

    const second = await chat(auth)
    assert.equal(second.status, 429)
    assert.equal(fake.calls.length, 3, "blocked 之后只打一次上游")
  } finally {
    fake.restore()
  }
})

test("trae device: 4011 的 429 文案说明是设备形状重试后仍被拒", async () => {
  const auth = { ...OLD_AUTH, metadata: { ...OLD_AUTH.metadata, uid: "uid-device-msg" } }
  const fake = installFetch(() => new Response(RATE_4011, { status: 200, headers: { "content-type": "text/event-stream" } }))
  try {
    const res = await chat(auth)
    const json = await res.json()
    assert.match(json.error.message, /15 位设备 id \+ 64 位 machine id/)
    assert.match(json.error.message, /不是登录失效/)
  } finally {
    fake.restore()
  }
})

// 落盘目录必须真的在临时目录里（不许写进用户 ~/.cache/magpie）
test("trae device: 设备偏好写在 CPA_MULTI_CACHE_DIR 下", () => {
  const dir = join(process.env.CPA_MULTI_CACHE_DIR, "trae-device")
  assert.equal(existsSync(dir), true)
  const files = readdirSync(dir)
  assert.ok(files.length >= 1)
  const body = JSON.parse(readFileSync(join(dir, files[0]), "utf8"))
  assert.equal(typeof body.deviceId, "string")
})