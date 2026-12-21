// 请求头。三套：登录 / 聊天 / 计费，另外一套 /v3/config 的目录探测。
//
// 每个头都是上游 APISIX 网关的画像校验输入，少一个就 401 / 11128：
//   · X-Product 必须区分 realm（CN=SaaS；Intl 走 IDE 头族，且**不要** X-Requested-With）
//   · X-Conversation-* 三兄弟是普通聊天**也必须**带的会话相关性头（PR #43/#44/#45），
//     否则 Global/Intl 回 11128 "request illegal"
//   · X-Refresh-Token **绝不能**出现在聊天请求上（只是续期端点的凭证）
//
// 依据：main.go:549-674（commonHeaders / backendHeaders）、billing.go:168-193、
//       workbuddy/usage_config.go:446-453、models.go:698-722。

import { CLIENT_UA, GROWTH_DESKTOP_UA, OFFICIAL_CHAT_UA, REALMS, V3_CONFIG_CLI_UA, WB_APP_VERSION, normalizeRegion, platformOf, regionOf } from "./context.mjs"
import { growthClientToken, officialMessageID, randomHex, randomUUID } from "./util.mjs"

/**
 * 登录/状态端点的基础头（main.go:549-556 + loginHeaders）。
 * @param {string} region
 */
export function loginHeaders(region) {
  const realm = REALMS[normalizeRegion(region)]
  /** @type {Record<string,string>} */
  const h = {
    "content-type": "application/json",
    accept: "application/json, text/plain, */*",
    "x-requested-with": "XMLHttpRequest",
    origin: realm.origin,
    referer: `${realm.origin}/`,
    "user-agent": CLIENT_UA,
  }
  // Intl 登录入口只有 IDE 客户端，且必须丢掉 X-Requested-With（oauth.go:80-91）。
  if (normalizeRegion(region) === "intl") {
    delete h["x-requested-with"]
    Object.assign(h, {
      "x-ide-type": "IDE",
      "x-ide-name": "CodeBuddy",
      "x-ide-version": "1.100.0",
      "x-product-version": "1.100.0",
    })
  }
  return h
}

/**
 * 聊天请求头（main.go:602-674 backendHeaders 的逐条移植）。
 *
 * `conversation` 给会话标识时用给定值，缺省退回随机（登录/自检等一次性请求）。
 * ⚠ 会话 id 必须**稳定**，否则上游提示词缓存永远不命中：同一账号随机换
 *   X-Conversation-ID 时 hit=0，复用同一套时 hit≈2304/2433（实测见 conversation.mjs）。
 *
 * @param {any} auth
 * @param {{ conversation?: { conversationId: string, requestId: string, messageId: string } }} [opts]
 */
export function chatHeaders(auth, opts = {}) {
  const region = regionOf(auth)
  const realm = REALMS[region]
  const meta = auth?.metadata ?? {}
  const platform = platformOf(auth)

  /** @type {Record<string,string>} */
  const h = {
    "content-type": "application/json",
    accept: "application/json, text/plain, */*",
    "x-requested-with": "XMLHttpRequest",
    origin: realm.origin,
    referer: `${realm.origin}/`,
    "user-agent": CLIENT_UA,
    "x-product": "SaaS",
  }

  // IDE 平台 token 的客户端身份（applyPlatformHeaders）
  if (platform === "ide") {
    Object.assign(h, {
      "x-ide-type": "CodeBuddyIDE",
      "x-ide-name": "CodeBuddyIDE",
      "x-ide-version": "4.9.7",
      "x-product-version": "4.9.7",
    })
  }
  // Intl realm 覆盖成 IDE 头族，并删掉 X-Requested-With（applyRealmHeaders）
  if (region === "intl") {
    delete h["x-requested-with"]
    Object.assign(h, {
      "x-ide-type": "IDE",
      "x-ide-name": "CodeBuddy",
      "x-ide-version": "1.100.0",
      "x-product-version": "1.100.0",
    })
  }
  // 官方 WorkBuddy 桌面客户端在聊天上带自己的身份，空着才填。
  // ⚠ 2026-11-28：X-IDE-Version 从写死的 5.5.6 升到官方当前版（dj 的 main.go：
  //   5.5.6 这个抓包代次已不在更新通道里，陈旧客户端代次本身就是风控信号）。
  if (!h["x-ide-name"]) {
    Object.assign(h, {
      "x-ide-name": "WorkBuddy",
      "x-ide-type": "WorkBuddy",
      "x-ide-version": WB_APP_VERSION,
    })
  }
  // 会话相关性头（main.go backendHeaders，2026-12-06 形状）：
  //   · X-Conversation-ID / Request-ID = growthClientToken()（虚线 hex，非 v4）
  //   · X-Conversation-Message-ID：CN 走官方 CLI 的 32 位 hex；Global/Intl 保持虚线 id
  //   · X-Request-ID 必须与 Message-ID 相同（identity_headers.go:171-179）
  // 2026-12-18：优先用调用方算好的稳定 id（conversation.mjs），缓存才命中。
  const conv = opts?.conversation
  h["x-conversation-id"] = conv?.conversationId || growthClientToken()
  h["x-conversation-request-id"] = conv?.requestId || growthClientToken()
  const messageID = conv?.messageId || (region === "cn" ? officialMessageID() : growthClientToken())
  h["x-conversation-message-id"] = messageID
  h["x-request-id"] = messageID

  // 2026-11-15 起官方客户端的完整网关头族（dj identity_headers.go applyIdentityHeaders，
  // 从官方 5.11.3 → 5.13.1 桌面逆向；头族构造逐字节一致，只漂版本串）。
  // 旧版插件缺这些头曾导致 Global/Intl 11128 "request illegal"。
  // UA：只在仍是旧插件 UA 时覆盖（realm 覆盖过的保留）。
  if (!h["user-agent"] || h["user-agent"] === CLIENT_UA) {
    h["user-agent"] = OFFICIAL_CHAT_UA
  }
  if (!h["x-private-data"]) h["x-private-data"] = "true"
  if (!h["x-codebuddy-request"]) h["x-codebuddy-request"] = "1"
  if (!h["x-agent-intent"]) h["x-agent-intent"] = "craft"
  if (!h["x-agent-purpose"]) h["x-agent-purpose"] = "conversation"
  // 2026-12-06：CLI buildConversationHeaders 每次模型调用都带这两个；
  // 2026-12-16：5.13.1 追加 X-Agent-Core: agent-cli；
  // 2026-12-21：5.13.2 的 CLI bundle（2.185.0）仍然发送这三个头（桌面 VLM 路径不带，
  //   但插件走的是 agent-CLI 的 /v2/chat/completions，所以保留）。
  if (!h["x-agent-runtime"]) h["x-agent-runtime"] = "other"
  if (!h["x-agent-type"]) h["x-agent-type"] = "main"
  if (!h["x-agent-core"]) h["x-agent-core"] = "agent-cli"
  // acp-connection-id：每请求一个 v4 uuid（插件没有长连 ACP 会话，每次新连接）
  if (!h["acp-connection-id"]) h["acp-connection-id"] = randomUUID()
  // trace 家族（applyTraceHeaders）：tid=16B hex, span=8B hex, parent=8B hex, sampled=1
  if (!h["traceparent"]) {
    const tid = randomHex(16)
    const span = randomHex(8)
    const parent = randomHex(8)
    h["traceparent"] = `00-${tid}-${span}-01`
    h["b3"] = `${tid}-${span}-1-${parent}`
    h["x-b3-traceid"] = tid
    h["x-b3-parentspanid"] = parent
    h["x-b3-spanid"] = span
    h["x-b3-sampled"] = "1"
    if (!h["x-trace-id"]) h["x-trace-id"] = tid
  }

  const access = String(auth?.access ?? auth?.key ?? "")
  if (access) h.authorization = `Bearer ${access}`
  else h["x-no-authorization"] = "1"

  const uid = String(meta.uid ?? "")
  if (uid) h["x-user-id"] = uid
  else h["x-no-user-id"] = "1"

  const ent = String(meta.enterpriseId ?? "")
  if (ent) h["x-enterprise-id"] = ent
  else h["x-no-enterprise-id"] = "1"

  const domain = String(meta.domain ?? "")
  if (domain) h["x-domain"] = domain
  else h["x-no-department-info"] = "1"

  // 2026-12-06：官方客户端让 X-Tenant-Id 与 X-Enterprise-Id 成对出现；
  // 聊天路径此前只有 billing 平面带它。缺省用 X-No-Tenant-Id 标记。
  if (ent) h["x-tenant-id"] = ent
  else h["x-no-tenant-id"] = "1"

  return h
}

/**
 * 计费/额度端点头（billing.go:168-193）。
 * @param {any} auth
 */
export function billingHeaders(auth) {
  const meta = auth?.metadata ?? {}
  /** @type {Record<string,string>} */
  const h = {
    authorization: `Bearer ${String(auth?.access ?? auth?.key ?? "")}`,
    accept: "application/json",
    "content-type": "application/json",
    // 对齐社区 @magpie-community/opencode-workbuddy-auth 的 meterAsked：
    // billing 平面用 WorkBuddy 客户端身份，不是聊天/登录的 CodeBuddy/CLI 身份。
    "user-agent": `WorkBuddy/${WB_APP_VERSION}`,
    "x-product": "SaaS",
    "x-ide-type": "WorkBuddy",
  }
  const uid = String(meta.uid ?? "")
  if (uid) h["x-user-id"] = uid
  const ent = String(meta.enterpriseId ?? "")
  if (ent) {
    h["x-enterprise-id"] = ent
    h["x-tenant-id"] = ent
  }
  const domain = String(meta.domain ?? "")
  if (domain) h["x-domain"] = domain
  return h
}

/**
 * `/v3/config` 目录探测头（models.go:698-722）。
 * @param {any} auth
 * @param {string} [ua]
 */
export function v3ConfigHeaders(auth, ua) {
  const region = regionOf(auth)
  const meta = auth?.metadata ?? {}
  const userAgent = ua || ""
  /** @type {Record<string,string>} */
  const h = {
    authorization: `Bearer ${String(auth?.access ?? auth?.key ?? "")}`,
    accept: "application/json, text/plain, */*",
    "x-requested-with": "XMLHttpRequest",
    "x-domain": REALMS[region].domain,
    "x-product": "SaaS",
    "user-agent": userAgent,
    "x-codebuddy-request": "1",
  }
  if (userAgent === V3_CONFIG_CLI_UA) {
    Object.assign(h, { "x-ide-type": "CLI", "x-ide-name": "CLI", "x-ide-version": "2.63.2" })
  }
  const uid = String(meta.uid ?? "")
  if (uid) h["x-user-id"] = uid
  return h
}
