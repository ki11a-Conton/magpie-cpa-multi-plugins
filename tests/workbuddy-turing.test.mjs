// WorkBuddy 5.13.2 的 Turing 设备风控头（X-Device-Token）
//   · 有 token 时注入 x-device-token
//   · 同进程缓存，不重复向 SDK 取
//   · 没有 token（未安装 WorkBuddy / SDK 失败）时静默省略
//   · 测试环境默认禁用真实 SDK/网络

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-wb-turing-"))

import test from "node:test"
import assert from "node:assert/strict"

import { _internals, turingDeviceToken, withTuringDeviceToken } from "../src/providers/workbuddy/turing.mjs"

const AUTH = { access: "AT", metadata: { region: "cn", uid: "u1" } }

test("workbuddy turing: 有 token 时写入 x-device-token 并缓存", async () => {
  _internals.reset()
  let calls = 0
  _internals.setTestTokenSource(async () => {
    calls += 1
    return "v3:test-device-token"
  })
  const a = await withTuringDeviceToken({ "x-user-id": "u1" }, AUTH)
  assert.equal(a["x-device-token"], "v3:test-device-token")
  assert.equal(a["x-user-id"], "u1", "不覆盖已有头")
  const b = await withTuringDeviceToken({}, AUTH)
  assert.equal(b["x-device-token"], "v3:test-device-token")
  assert.equal(calls, 1, "同进程应复用缓存 token")
  _internals.reset()
})

test("workbuddy turing: SDK 返回空/失败时静默省略头", async () => {
  _internals.reset()
  _internals.setTestTokenSource(async () => {
    throw new Error("TURING_UNAVAILABLE")
  })
  await assert.rejects(() => turingDeviceToken(), /TURING_UNAVAILABLE/)
  _internals.setTestTokenSource(async () => "")
  const h = await withTuringDeviceToken({}, AUTH)
  assert.equal(h["x-device-token"], undefined)
  _internals.reset()
})

test("workbuddy turing: 测试环境默认不触发真实 SDK（token 为空）", async () => {
  _internals.reset()
  assert.equal(await turingDeviceToken(), "")
  const h = await withTuringDeviceToken({}, AUTH)
  assert.equal(h["x-device-token"], undefined)
})
