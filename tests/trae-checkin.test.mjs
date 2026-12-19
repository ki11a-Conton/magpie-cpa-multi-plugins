// Trae 签到回归：
//   · 每次尝试用全新 16 位数字 x-device-id（源 v0.12.65+，登录 deviceId 会 9074）
//   · body 外层 × scheme 内层；9074 跳过同 body 的 Bearer，不能被 1001 覆盖
//   · HTTP 444 / 非 JSON 不伪装成 code=0
//   · claim code=0 后必须回查 status.checked_in

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-trae-checkin-"))

import test from "node:test"
import assert from "node:assert/strict"

import { checkinHook, newCheckinDeviceId } from "../src/providers/trae/checkin.mjs"

const AUTH = {
  access: "AT-CHECKIN",
  refresh: "RT",
  expires: Date.now() + 3600_000,
  uid: "uid-checkin",
  metadata: { uid: "uid-checkin", variant: "cn", deviceId: "1234567890123456", machineId: "m1" },
}

function installFetch(handler) {
  const old = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    const call = { url: String(url), init, headers: init.headers ?? {}, body: init.body }
    calls.push(call)
    return handler(call, calls.length)
  }
  return {
    calls,
    restore() {
      globalThis.fetch = old
    },
  }
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

test("trae checkin: 设备号是每次新铸的 16 位数字，不是登录 deviceId", () => {
  const seen = new Set()
  for (let i = 0; i < 50; i++) {
    const id = newCheckinDeviceId()
    assert.match(id, /^[0-9]{16}$/)
    seen.add(id)
  }
  assert.ok(seen.size >= 49, "50 次生成应几乎全不重复")
})

test("trae checkin: 正常签到成功，status→claim→回查共用同一随机设备号", async () => {
  const fake = installFetch((call, n) => {
    if (n === 1) return json({ code: 0, enable: true, checked_in: false, did_checked_in: false, credits: 50, extra_credits: 100, message: "success" })
    if (n === 2) return json({ code: 0, message: "success" })
    return json({ code: 0, enable: true, checked_in: true, did_checked_in: true, credits: 50, extra_credits: 100, message: "success" })
  })
  try {
    const out = await checkinHook()(async () => AUTH)
    assert.equal(out.outcome, "claimed")
    assert.equal(out.credit, 150)
    assert.match(out.message, /签到成功/)
    assert.equal(fake.calls.length, 3)
    const dids = fake.calls.map((c) => c.headers["x-device-id"])
    assert.match(dids[0], /^[0-9]{16}$/)
    assert.ok(fake.calls.every((c) => c.headers["x-device-id"] === dids[0]), "同一轮必须配对同一个 did")
    assert.notEqual(dids[0], AUTH.metadata.deviceId, "不能用登录 deviceId")
    assert.equal(fake.calls[0].headers.authorization, "Cloud-IDE-JWT AT-CHECKIN")
    assert.equal(fake.calls[0].body, '{"req_source":1}')
    assert.match(fake.calls[0].url, /checkin_credits\/status$/)
    assert.match(fake.calls[1].url, /checkin_credits\/claim$/)
  } finally {
    fake.restore()
  }
})

test("trae checkin: 全 9074 时保留 9074 原文，不尝试 Bearer、不被 1001 覆盖", async () => {
  const fake = installFetch(() =>
    json({ code: 9074, message: "当前参与用户太多，请稍后再试" }),
  )
  try {
    const out = await checkinHook()(async () => AUTH)
    assert.equal(out.outcome, "failed")
    assert.match(out.message, /9074/)
    assert.match(out.message, /当前参与用户太多/)
    // 9074 是瞬时“参与人数过多”：每轮 3 个 req_source 各一次、不试 Bearer；最多 3 轮
    assert.equal(fake.calls.length, 9, "3 个 req_source × 3 轮（每轮换新设备号）")
    assert.ok(fake.calls.every((c) => String(c.headers.authorization).startsWith("Cloud-IDE-JWT ")))
    const dids = new Set(fake.calls.map((c) => c.headers["x-device-id"]))
    assert.equal(dids.size, 3, "每轮必须换新的 16 位设备号")
  } finally {
    fake.restore()
  }
})

test("trae checkin: 9074 第一轮被拒，换新设备号重试后签到成功", async () => {
  let round1 = 0
  const fake = installFetch((call, n) => {
    if (round1 < 3) {
      round1++
      return json({ code: 9074, message: "当前参与用户太多，请稍后再试" })
    }
    if (String(call.url).endsWith("/status")) {
      return json({ code: 0, enable: true, checked_in: false, did_checked_in: false, credits: 50, extra_credits: 100 })
    }
    if (String(call.url).endsWith("/claim")) return json({ code: 0, message: "success" })
    return json({ code: 0, enable: true, checked_in: true, did_checked_in: true, credits: 50, extra_credits: 100 })
  })
  try {
    const out = await checkinHook()(async () => AUTH)
    assert.equal(out.outcome, "claimed")
    assert.equal(fake.calls.length, 6, "第一轮 3 个 req_source + 第二轮 status/claim/回查")
    const firstRoundDid = fake.calls[0].headers["x-device-id"]
    const secondRoundDid = fake.calls[3].headers["x-device-id"]
    assert.notEqual(firstRoundDid, secondRoundDid, "重试轮必须换新设备号")
  } finally {
    fake.restore()
  }
})

test("trae checkin: Cloud-IDE-JWT 被 1001 拒绝时回退 Bearer（同 body）", async () => {
  const fake = installFetch((call) => {
    if (String(call.headers.authorization).startsWith("Bearer ")) {
      return json({ code: 0, enable: true, checked_in: true, did_checked_in: true, credits: 50, extra_credits: 100, message: "success" })
    }
    return json({ code: 1001, enable: false, message: "We're sorry, but we are not able to authenticate you." })
  })
  try {
    const out = await checkinHook()(async () => AUTH)
    assert.equal(out.outcome, "done")
    assert.match(out.message, /今天已签到/)
    assert.equal(fake.calls.length, 2, "同一 req_source：Cloud-IDE-JWT 失败后回退 Bearer")
    assert.equal(fake.calls[0].body, fake.calls[1].body)
  } finally {
    fake.restore()
  }
})

test("trae checkin: 444 HTML 重试一次；两次都 444 不伪装成 code=0", async () => {
  let n = 0
  const fake = installFetch(() => {
    n += 1
    return new Response("<!DOCTYPE html><html><body><h1>Access Denied</h1><p>X-TT-System-Error: 3</p></body></html>", {
      status: 444,
      headers: { "content-type": "text/html" },
    })
  })
  try {
    const out = await checkinHook()(async () => AUTH)
    assert.equal(out.outcome, "failed")
    assert.match(out.message, /HTTP 444/)
    assert.ok(n >= 2, "444 应至少先重试一次")
  } finally {
    fake.restore()
  }
})

test("trae checkin: 444 后重试成功可正常签到", async () => {
  const fake = installFetch((call, n) => {
    if (n === 1) return new Response("Access Denied", { status: 444 })
    if (n === 2) return json({ code: 0, enable: true, checked_in: false, did_checked_in: false, credits: 50, extra_credits: 100 })
    if (n === 3) return json({ code: 0, message: "success" })
    return json({ code: 0, enable: true, checked_in: true, did_checked_in: true, credits: 50, extra_credits: 100 })
  })
  try {
    const out = await checkinHook()(async () => AUTH)
    assert.equal(out.outcome, "claimed")
    assert.equal(fake.calls.length, 4)
  } finally {
    fake.restore()
  }
})
