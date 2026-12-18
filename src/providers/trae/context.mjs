// Trae 三个谱系的常量、头族与静态模型表。
//
// 一个 provider 覆盖三条谱系（variant）—— 它们**共用 OAuth 骨架，聊天协议不同**：
//
//   cn    Trae Code CN     client_id ono9krqynydwx5  → llm_utils_chat（IDE SOLO 协议）
//   solo  Trae SOLO CN     client_id en1oxy7wnw8j9n  → llm_utils_chat（同上，client id 不同）
//   intl  Trae Intl        client_id ono9krqynydwx5  → Web SOLO remote（chat_sessions + events）
//
// 维度只有两个（cockpit-tools 的 2×2 谱系矩阵）：solo 与否决定 client_id，
// CN 与否决定域名。function 一律 `solo_work_lite` —— 该端点在 v0.12.79 实测**只**
// 接受这一个值，其余值（inline_chat 等）一律流内 4001（issue #9）。
//
// 依据：upstream/constants.go:4-42、upstream/variant.go:32-118、variant.go:16-90、
//       intlupstream/client.go:28-178。

import { configModel } from "../../core/models.mjs"

export const PROVIDER = "cpa-trae"
export const PROVIDER_NAME = "CPA Trae"
export const API_BASE = "https://trae-api-cn.mchost.guru/api/agent/v3"
// 图标用 magpie 内置的社区图标（trae.svg，yetone/magpie MIT），以 data URI 内嵌；
// 不依赖渲染时的网络。见 src/core/icons.mjs。
export { ICON_TRAE as ICON } from "../../core/icons.mjs"

/** token 到期前 10 分钟续（Cloud-IDE-JWT ~14 天，但 IDE 侧会提前失效）。 */
export const REFRESH_LEAD_MS = 10 * 60_000

/** 谱系（按账号）。 */
export const VARIANT = Object.freeze({ cn: "cn", solo: "solo", intl: "intl" })

export const VARIANT_LABEL = Object.freeze({
  cn: "Trae CN",
  solo: "Trae SOLO CN",
  intl: "Trae Intl",
})

/** CN/SOLO 上游（IDE SOLO 协议）。 */
export const CN = Object.freeze({
  agentHost: "https://trae-api-cn.mchost.guru",
  ugHost: "https://api.trae.cn",
  oauthHost: "https://api.trae.com.cn",
  consoleHost: "https://www.trae.cn",
  appId: "6eefa01c-1036-4c7e-9ca5-d891f63bfcd8",
  // 客户端版本串（upstream/constants.go IdeVersion）。
  // ⚠ 2026-12-18：官方自更新到 **3.4.38**（12-16 构建，product.json appVersion /
  //   DisplayVersion 3.4.38，buildVersion 2.3.119685）。对比 3.4.25 vs 3.4.38 的
  //   harness.dll 头表：chat 所需头族无变化（仅新增无关的可选头
  //   X-Trae-Exec-Review-Capability），版本码继续保留 20260820。
  //   旧版本串 = 更新通道不再分发的陈旧代次，本身就是风控信号。
  ideVersion: "3.4.38",
  // ug 系（积分/额度请求的 App-Version）在源里是独立常量 ugIdeVersion：
  // 2026-12-18 一并从 3.4.18 补到 3.4.38（3.4.25 那次漏同步）。
  ugIdeVersion: "3.4.38",
  // IdeVersionCode 决定模型配置表，保留 20260820 的实测结论（6/6 模型全通过）；
  // 3.4.38 的 traeVersionCode=20250325 是另一套编码体系，不能混用。
  ideVersionCode: "20260820",
  deviceBrand: "83DG",
  osVersion: "Windows 11 Pro",
  epChat: "/api/agent/v3/llm_utils_chat",
  epModels: "/api/ide/v1/get_detail_param",
  epExchange: "/cloudide/api/v3/trae/oauth/ExchangeToken",
  epUserInfo: "/cloudide/api/v3/trae/GetUserInfo",
  epEntUsage: "/trae/api/v2/pay/ide_user_ent_usage",
  epPayStatus: "/trae/api/v1/pay/ide_user_pay_status",
  defaultHost: "https://api.trae.cn",
  /** 登录页 OAuth 常量。 */
  oauthAuthFrom: "trae",
  oauthPluginVersion: "1.0.0",
  oauthDeviceType: "windows",
  oauthEnv: "prod",
  oauthAppType: "trae",
  loginGuidance: [
    "https://api.trae.cn/cloudide/api/v3/trae/GetLoginGuidance",
    "https://api.trae.com.cn/cloudide/api/v3/trae/GetLoginGuidance",
    "https://www.trae.cn/cloudide/api/v3/trae/GetLoginGuidance",
  ],
  accountOrigins: ["https://api.trae.cn", "https://api.trae.com.cn", "https://www.trae.cn"],
})

/** Intl 上游（Web SOLO remote 协议）。 */
export const INTL = Object.freeze({
  base: "https://core-normal.trae.ai/api/remote/v1",
  oauthHost: "https://api.marscode.com",
  payBase: "https://grow-normal.trae.ai",
  webOrigin: "https://work.trae.ai",
  payUA: "Trae/3.5.66",
  epChatSessions: "/chat_sessions",
  epModels: "/models",
  epUserInfo: "/cloudide/api/v3/trae/GetUserInfo",
  epEntUsage: "/trae/api/v1/pay/ide_user_ent_usage",
  loginGuidance: [
    "https://api.marscode.com/cloudide/api/v3/trae/GetLoginGuidance",
    "https://api.trae.ai/cloudide/api/v3/trae/GetLoginGuidance",
    "https://www.trae.ai/cloudide/api/v3/trae/GetLoginGuidance",
  ],
  accountOrigins: [
    "https://growsg-normal.trae.ai",
    "https://grow-normal.trae.ai",
    "https://grow-normal.traeapi.us",
    "https://api.marscode.com",
    "https://api.trae.ai",
  ],
})

/** 按 variant 取 client_id（solo 谱系与 CN 谱系的唯一差别）。 */
export function clientIdFor(variant) {
  return variant === "solo" ? "en1oxy7wnw8j9n" : "ono9krqynydwx5"
}

/** 聊天 function：v0.12.79 起全谱系只有这一个活值。 */
export function functionFor(_variant) {
  return "solo_work_lite"
}

/** OAuth `auth_from`（SOLO 谱系是 "solo"）。 */
export function authFromFor(variant) {
  return variant === "solo" ? "solo" : "trae"
}

/** 设备平台码（DeviceInfo.PlatformCode）。 */
export function platformCodeFor(variant) {
  return variant === "solo" ? "SOLO_PC" : "IDE_PC"
}

/** 设备名（CN/SOLO 与 Intl 在 Go 源里是两套常量）。 */
export function deviceNameFor(variant) {
  return variant === "intl" ? "DESKTOP-CPAINTL" : "DESKTOP-CPASOLO"
}

export function isIntl(variant) {
  return variant === "intl"
}

/**
 * 账号谱系：显式记录优先，其次域名/主机嗅探，最后 cn。
 * @param {any} auth
 */
export function variantOf(auth) {
  const meta = auth?.metadata ?? {}
  const explicit = String(meta.variant ?? "").trim().toLowerCase()
  if (explicit === "cn" || explicit === "solo" || explicit === "intl") return explicit
  const domain = String(meta.domain ?? "").toLowerCase()
  if (domain.includes("trae.ai") || domain.includes("marscode")) return "intl"
  return "cn"
}

/**
 * 模型 id 里带的谱系命名空间：`-intl`（Intl）。CN/SOLO 共用同一份目录，不加后缀。
 * 依据：intl_main.go:310-320（Intl 的 id 带 `-intl`）、upstream/payload.go:242-264。
 */
export function isIntlModel(model) {
  const m = String(model ?? "").trim().toLowerCase()
  return m.endsWith("-intl") || m === "auto" || m === "work"
}

/** 发上游前剥掉本插件的命名空间后缀（只剥一次，避免误伤真名）。 */
export function sanitizeModelName(model, variant) {
  let m = String(model ?? "").trim()
  if (variant === "solo") m = m.replace(/-solo$/, "")
  m = m.replace(/-intl$/, "")
  return m.trim()
}

/** 默认 config 名（实测可用）。 */
export const DEFAULT_MODEL = "glm-5.2"

/**
 * 静态模型表（未登录时的唯一来源）。
 *
 * CN/SOLO 段 = 源里 staticSoloModels 的 2026-09 快照（main.go:749-766），
 * 已剔除 solo_agent-only 死键（agnes-2.0-flash / agnes-agent-x /
 * deepseek-v4-flash / deepseek-v4-pro，upstream/client.go:462-467）。
 * Intl 段 = intlstaticModels（intl_main.go:310-320）。
 */
export function staticModels() {
  /** @type {Record<string, any>} */
  const out = {}
  for (const [id, name, context] of [
    ["DeepSeek-V4-Flash-Official", "DeepSeek-V4-Flash 正式版", 200_000],
    ["DeepSeek-V4-Pro-Official", "DeepSeek-V4-Pro 正式版", 200_000],
    ["Doubao-Seed-Evolving", "Seed-Evolving", 256_000],
    ["Doubao-Seed-2.1-Pro", "Seed-2.1-Pro", 256_000],
    ["Doubao-Seed-2.1-Turbo", "Seed-2.1-Turbo", 256_000],
    ["glm-5.2", "GLM-5.2", 200_000],
    ["glm-5.3", "GLM-5.3", 200_000],
    ["glm-5", "GLM-5", 200_000],
    ["kimi-k3", "Kimi-K3", 200_000],
    ["kimi-k2.7-code", "Kimi-K2.7-Code", 200_000],
    ["kimi-k2.6", "Kimi-K2.6", 200_000],
    ["minimax-m3", "MiniMax-M3", 200_000],
    ["qwen3.8-max", "Qwen3.8-Max", 200_000],
    ["qwen-3.7-plus", "Qwen3.7-Plus", 200_000],
  ]) {
    out[id] = configModel({ id, name, context, output: 32_000, tools: true, reasoning: false })
  }
  for (const [id, name] of [
    ["auto", "auto (由上游挑模型)"],
    ["work", "work (快速工作模式)"],
    ["gpt-5.2-intl", "GPT-5.2 (Intl)"],
    ["gemini-3.1-pro-intl", "Gemini 3.1 Pro (Intl)"],
    ["kimi-k2.5-intl", "Kimi K2.5 (Intl)"],
    ["claude-sonnet-4-5-intl", "Claude Sonnet 4.5 (Intl)"],
  ]) {
    out[id] = configModel({ id, name, context: 200_000, output: 32_000, tools: true, reasoning: false })
  }
  return out
}