// WorkBuddy 5.14.2 头族对齐的回归
// （identity_headers.go + main.go backendHeaders + task_events.go growthDesktopUA）。
//
// 背景（2026-12-31）：官方桌面端自更新 5.14.2（CLI 2.191.1）。逆向确认：
//   · CLI 聊天头族与 5.13.1 逐字一致，只有 X-IDE-Version 漂到 5.13.2；
//   · X-Agent-Core: agent-cli / X-Agent-Runtime / X-Agent-Type 仍在 CLI 里发送；
//   · 主进程新增 Turing 设备风控头 X-Device-Token（见 workbuddy-turing.test.mjs）。

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-wb-head-test-"))

import test from "node:test"
import assert from "node:assert/strict"

import { chatHeaders } from "../src/providers/workbuddy/headers.mjs"
import { CLIENT_UA, GROWTH_DESKTOP_UA, OFFICIAL_CHAT_UA, WB_APP_VERSION, WB_CLI_VERSION, staticModels } from "../src/providers/workbuddy/context.mjs"

const cnAuth = { access: "tok-1", metadata: { uid: "u1", region: "cn", domain: "copilot.tencent.com" } }

const V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const HEX16 = /^[0-9a-f]{32}$/
const HEX8 = /^[0-9a-f]{16}$/

test("wb: 版本常量对齐官方 5.14.2 / CLI 2.191.1", () => {
  assert.equal(WB_APP_VERSION, "5.14.2")
  assert.equal(WB_CLI_VERSION, "2.191.1")
  assert.equal(OFFICIAL_CHAT_UA, "WorkBuddy/5.14.2 WorkBuddy/5.14.2 CLI/2.191.1")
  assert.equal(GROWTH_DESKTOP_UA, OFFICIAL_CHAT_UA, "growth UA 同步同一对版本串")
  // 登录端点的 clientUA 不随桌面版漂移（main.go:90）
  assert.equal(CLIENT_UA, "CLI/2.108.1 CodeBuddy/2.108.1")
})

test("wb: 聊天 UA 是官方形状且带当前版本", () => {
  const h = chatHeaders(cnAuth)
  assert.equal(h["user-agent"], OFFICIAL_CHAT_UA)
})

test("wb: X-IDE-Version 升到官方当前版（不再是写死的 5.5.6）", () => {
  const h = chatHeaders(cnAuth)
  assert.equal(h["x-ide-version"], "5.14.2")
  assert.notEqual(h["x-ide-version"], "5.5.6")
})

test("wb: 官方网关头族齐全（X-Private-Data / x-codebuddy-request / X-Agent-*）", () => {
  const h = chatHeaders(cnAuth)
  assert.equal(h["x-private-data"], "true")
  assert.equal(h["x-codebuddy-request"], "1")
  assert.equal(h["x-agent-intent"], "craft")
  assert.equal(h["x-agent-purpose"], "conversation")
})

test("wb: acp-connection-id 每请求一个 v4 uuid", () => {
  const a = chatHeaders(cnAuth)
  const b = chatHeaders(cnAuth)
  assert.match(a["acp-connection-id"], V4_RE)
  assert.match(b["acp-connection-id"], V4_RE)
  assert.notEqual(a["acp-connection-id"], b["acp-connection-id"], "每请求新生成")
})

test("wb: trace 家族完整且 id 互相一致", () => {
  const h = chatHeaders(cnAuth)
  const tid = h["x-b3-traceid"]
  const span = h["x-b3-spanid"]
  const parent = h["x-b3-parentspanid"]
  assert.match(tid, HEX16)
  assert.match(span, HEX8)
  assert.match(parent, HEX8)
  assert.equal(h["traceparent"], `00-${tid}-${span}-01`)
  assert.equal(h["b3"], `${tid}-${span}-1-${parent}`)
  assert.equal(h["x-b3-sampled"], "1")
  assert.equal(h["x-trace-id"], tid)
})

test("wb: 会话头按官方形状：CN message id = 32 hex，X-Request-ID 同值", () => {
  const cn = chatHeaders(cnAuth)
  assert.match(cn["x-conversation-message-id"], /^[0-9a-f]{32}$/, "CN message-id 是 32 位 hex")
  assert.equal(cn["x-request-id"], cn["x-conversation-message-id"], "X-Request-ID 与 message-id 相同")
  assert.match(cn["x-conversation-id"], /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  assert.match(cn["x-conversation-request-id"], /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)

  // Global/Intl 的 message-id 保持虚线形（不是 CN 的 32-hex）
  const intl = chatHeaders({ access: "t", metadata: { uid: "u", region: "intl", domain: "codebuddy.ai" } })
  assert.match(intl["x-conversation-message-id"], /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  assert.equal(intl["x-request-id"], intl["x-conversation-message-id"])
})

test("wb: 2026-12 新头齐全（X-Agent-Runtime/Type/Core、X-Tenant-Id）", () => {
  const h = chatHeaders(cnAuth)
  assert.equal(h["x-agent-runtime"], "other")
  assert.equal(h["x-agent-type"], "main")
  assert.equal(h["x-agent-core"], "agent-cli")
  assert.equal(h["x-no-tenant-id"], "1", "无 enterpriseId 时用否定头")
  const withEnt = chatHeaders({
    access: "t",
    metadata: { uid: "u", region: "cn", domain: "copilot.tencent.com", enterpriseId: "ent-9" },
  })
  assert.equal(withEnt["x-tenant-id"], "ent-9")
  assert.equal(withEnt["x-enterprise-id"], "ent-9")
})

test("wb: 5.14.2 CLI 新头（X-Client-Version/Platform/Product、X-Feature-Module）", () => {
  const h = chatHeaders(cnAuth)
  assert.equal(h["x-client-version"], "5.14.2")
  assert.equal(h["x-client-platform"], process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux")
  assert.equal(h["x-client-product"], "WorkBuddy")
  assert.equal(h["x-feature-module"], "", "WorkBuddy 桌面 CLI 的 featureModule 为空（cli_local 只给独立 CLI）")
})

test("wb: 调用方已设的头不被覆盖（blank-only 语义）", () => {
  // intl 的 realm 覆盖优先：IDE 头族（x-ide-type=IDE / x-ide-name=CodeBuddy /
  // 版本 1.100.0）不被官方 WorkBuddy 身份冲掉；UA 仍是官方形状（realm 不改 UA）
  const intl = chatHeaders({ access: "t", metadata: { uid: "u", region: "intl", domain: "codebuddy.ai" } })
  assert.equal(intl["x-ide-type"], "IDE", "intl 的 realm 覆盖保留")
  assert.equal(intl["x-ide-name"], "CodeBuddy")
  assert.equal(intl["x-ide-version"], "1.100.0")
  assert.equal(intl["user-agent"], OFFICIAL_CHAT_UA)
})

test("wb: 静态模型表反映 11-28 渠道变化", () => {
  const models = staticModels()
  // glm-5.4 进了 CN 目录
  assert.ok(models["glm-5.4"], "glm-5.4 应在目录里")
  // auto / hy4-preview 已被上游下架，引导表不再广告死条目
  assert.equal(models["auto"], undefined, "auto 已下架（11102）")
  assert.equal(models["hy4-preview"], undefined, "hy4-preview 已下架（11102）")
  // 现役的还在
  assert.ok(models["glm-5.3-flash"] ?? models["glm-5.2"], "glm 家族仍在")
})

test("wb: 头值全部 header-safe（无换行/非 ASCII 控制符）", () => {
  const h = chatHeaders(cnAuth)
  for (const [k, v] of Object.entries(h)) {
    if (typeof v === "string") {
      assert.ok(!/[\r\n]/.test(v), `${k} 不能有换行`)
    }
  }
})
