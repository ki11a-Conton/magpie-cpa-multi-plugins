// Trae 版本串对齐的回归 —— 对齐 trae-patched-source 0.12.87
// （upstream/constants.go IdeVersion 3.4.25 → 3.4.38 + upstream/headers.go ugIdeVersion 3.4.18 → 3.4.38；
// IdeVersionCode 保持 20260820）。
//
// 背景（BUILD.md 2026-12-18）：官方 Trae CN 自更新 3.4.38（12-16 构建，buildVersion 2.3.119685）。
// 逆向结论：chat 所需头族无变化（仅新增无关的可选头 X-Trae-Exec-Review-Capability）。

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-trae-ver-test-"))

import test from "node:test"
import assert from "node:assert/strict"

import { CN, INTL } from "../src/providers/trae/context.mjs"
import { soloHeaders, ugHeaders, intlHeaders, oauthHeaders } from "../src/providers/trae/headers.mjs"

test("trae: IdeVersion 对齐官方 3.4.38（12-16 构建，插件 0.12.87）", () => {
  assert.equal(CN.ideVersion, "3.4.38")
  assert.notEqual(CN.ideVersion, "0.1.61", "旧抓包值 0.1.61 是陈旧代次，必须已淘汰")
  assert.equal(CN.ugIdeVersion, "3.4.38", "ug 系 App-Version 独立常量本次一并补到 3.4.38")
})

test("trae: IdeVersionCode 保持 20260820（决定模型表的实测依据）", () => {
  // 3.4.38 的 traeVersionCode=20250325 是另一套编码体系，不能混用
  assert.equal(CN.ideVersionCode, "20260820")
})

test("trae: IDE SOLO 头族把新版本串带到 x-ide-version / x-app-version-code / UA", () => {
  const auth = { access: "AT", metadata: { uid: "u", variant: "cn", deviceId: "d1", machineId: "m1" } }
  const h = soloHeaders(auth)
  assert.equal(h["x-ide-version"], "3.4.38")
  assert.equal(h["x-ide-version-code"], "20260820")
  assert.equal(h["x-app-version-code"], "20260820")
  assert.equal(h["user-agent"], "Trae/3.4.38")
  // app-version 头只在 ug 头族（soloHeaders 没有；ugHeaders 有）
  assert.equal(h["app-version"], undefined)
})

test("trae: ug 头族 UA 跟随 IdeVersion", () => {
  const auth = { access: "AT", metadata: { uid: "u", variant: "cn", deviceId: "d1" } }
  const h = ugHeaders(auth, "cn")
  assert.match(String(h["user-agent"]), /^VSCode 1\.107\.1 \(TRAE CN\)$/)
  // ugHeaders 的 app-version 头用独立的 CN.ugIdeVersion
  assert.equal(h["app-version"], "3.4.38")
})

test("trae: Intl 的版本串独立（3.5.66，不是 CN 的 3.4.38）", () => {
  assert.equal(INTL.payUA, "Trae/3.5.66")
})

test("trae: OAuth 头默认 UA 用 CN 版本串", () => {
  const h = oauthHeaders()
  assert.equal(h["user-agent"], "Trae/3.4.38")
})

test("trae: intl 头族不含 CN 版本串（Web SOLO remote 不带 UA 版本）", () => {
  const auth = { access: "AT", metadata: { uid: "u", region: "US" } }
  const h = intlHeaders(auth)
  assert.ok(!String(h["user-agent"] ?? "").includes("3.4.38"), "intl UA 是 Chrome 形状")
})
