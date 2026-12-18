// Qoder 的站点常量、区域表与静态模型目录。
//
// 来源：upstream/cpa-multi-plugins/plugins/qoder/{main.go,region.go,models.go}
//
// ⚠ Qoder 是**一个**上游、**两个**区域。CN 与 Intl 的差别只有三组常量：
//   登录站点 / openapi（业务 + 配额）/ gateway（推理）。所有请求点都必须走
//   本文件的 *For(region) 函数，不许直接写域名 —— 一个账号只能落在它自己
//   的区域内（region.go 的注释：跨区会把 CN 目录发给 Intl 账号）。

import { configModel } from "../../core/models.mjs"

// ── 身份 ─────────────────────────────────────────────────────────────────────
// 这两个值是**对外契约**，与 docs/PORT-CONTRACT.md §二 一致，不许改。
export const PROVIDER = "cpa-qoder"
export const PROVIDER_NAME = "CPA Qoder"
export const SDK = "@ai-sdk/openai-compatible"

// ── 区域 ─────────────────────────────────────────────────────────────────────
export const REGION_CN = "cn"
export const REGION_INTL = "intl"

/**
 * @typedef {{ region: string, domain: string, website: string, openapi: string,
 *             gateway: string, redirectUri: string }} RegionSite
 * @type {Record<string, RegionSite>}
 */
export const REGIONS = {
  [REGION_CN]: {
    region: REGION_CN,
    domain: "qoder.com.cn",
    // authBaseUrl（region.go / oauth.go）：桌面客户端 v0.4.x 用 qoder.cn，
    // 不是 qoderwork 时代的 qoder.com.cn。
    website: "https://qoder.cn",
    openapi: "https://openapi.qoder.com.cn",
    gateway: "https://gateway.qoder.com.cn",
    // CN 的 authRedirectUris.stable = null → redirect_uri 从 URL 中**省略**。
    redirectUri: "",
  },
  [REGION_INTL]: {
    region: REGION_INTL,
    domain: "qoder.com",
    website: "https://qoder.com",
    openapi: "https://openapi.qoder.sh",
    gateway: "https://api3.qoder.sh",
    redirectUri: "qoder-app://",
  },
}

/**
 * 把任意区域提示归一成 cn / intl（region.go normalizeRegion）。
 * 认 "global" 这种历史写法，其余一律 cn —— 与源一致（默认 cn）。
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeRegion(value) {
  const v = String(value ?? "").trim().toLowerCase()
  if (v === REGION_INTL || v === "global") return REGION_INTL
  return REGION_CN
}

/**
 * 解析一个账号的归属区域（region.go authRegion 的三级回退）：
 *   1. 显式 metadata.region
 *   2. 历史遗留：看 metadata.domain / 上游 host 里的域名特征
 *   3. 默认 cn
 * @param {any} auth
 * @returns {string}
 */
export function regionOf(auth) {
  const meta = auth?.metadata ?? {}
  if (String(meta.region ?? "").trim()) return normalizeRegion(meta.region)
  const domain = String(meta.domain ?? auth?.domain ?? "").toLowerCase()
  if (domain.includes("qoder.sh")) return REGION_INTL
  if (domain.includes("qoder.com") && !domain.includes("qoder.com.cn")) return REGION_INTL
  return REGION_CN
}

/** @param {string} region @returns {RegionSite} */
export function siteOf(region) {
  return REGIONS[normalizeRegion(region)] ?? REGIONS[REGION_CN]
}

// ── 桌面客户端协议常量 ───────────────────────────────────────────────────────
// 官方桌面客户端 v0.4.3 的 client_id，CN 与 Intl 共用（oauth.go:235）。
export const CLIENT_ID = "732aef47-9cf2-46a2-95fe-4cebb5d0d1fa"
// COSY 协议版本（sign.go headers() / business.version）。
// 2026-12-14：官方 Qoder CN 自更新到 0.6.9（客户端 getVersion()），
// cosy-version 与 signed payload 的 cosyVersion 都跟到 0.6.9。
export const COSY_VERSION = "0.6.9"
export const COSY_CLIENT_TYPE = "5"
// 官方 Electron 客户端 UA（identity.go officialQoderUA，0.6.9 / Electron 43.8.4 / Chromium 150.0.7871.250）。
export const QODER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
  "Qoder CN/0.6.9 Chrome/150.0.7871.250 Electron/43.8.4 Safari/537.36"
// billing 平面的身份头（billing.go:44-47，2026-12-14 跟到 0.6.9）。
export const BILLING_CLIENT_TYPE = "10"
export const BILLING_CLIENT_VERSION = "0.6.9"

// 推理端点（region.go endpointChatFor / endpointModelsFor）。
export const CHAT_PATH =
  "/algo/api/v2/service/pro/sse/agent_chat_generation?FetchKeys=llm_model_result&AgentId=agent_common&Encode=1"
export const MODELS_PATH = "/algo/api/v2/model/list?Encode=1"

// 业务端点（main.go:92-98，openapi 平面，jt-/dt- Bearer，无 COSY）。
export const PATH_JOB_TOKEN_EXCHANGE = "/api/v1/jobToken/exchange"
export const PATH_JOB_TOKEN_REFRESH = "/api/v1/jobToken/refresh"
export const PATH_DEVICE_TOKEN_REFRESH = "/api/v1/deviceToken/refresh"
export const PATH_DEVICE_TOKEN_POLL = "/api/v1/deviceToken/poll"
export const PATH_USERINFO = "/api/v1/userinfo"
export const PATH_QUOTA_USAGE = "/api/v2/quota/usage"
export const PATH_USER_PLAN = "/api/v2/user/plan"

// 登录页（oauth.go startLoginWithRegion）。
export const PATH_DEVICE_SELECT = "/device/selectAccounts"
export const PATH_SIGN_IN = "/users/sign-in"

/** 设备授权页 URL 的有效期（oauth.go loginTTL = 10 分钟）。 */
export const LOGIN_TTL_MS = 10 * 60_000

/**
 * 提前多久续期。dt- 30 天，但作业/job token 只有 24 小时，而配额与模型目录
 * 都要一个可用 token —— 提前 30 分钟足够覆盖一次对话，又不至于频繁续期。
 */
export const REFRESH_LEAD_MS = 30 * 60_000

/** 上游对 dt-/jt- 一律 30 天兜底（oauth.go deviceExpiryUnix）。 */
export const DEFAULT_TOKEN_TTL_MS = 30 * 24 * 60 * 60_000

/**
 * 静态模型表 —— **config 形状**（modalities 数组 + tool_call）。
 *
 * 键就是上游模型键（models.go wbModels 的 ID），这样 magpie 传来的 model
 * 可以直接当上游键用（body.mjs 的 cpaToUpstreamKey 再兜一层人类别名）。
 *
 * ⚠ 全部 `vision: false`：body.go:298 明确拒绝 image_url —— 上游
 * agent_chat_generation 的 body 里**没有**图像字段，纯图与图文混排都会被拒。
 * 在这里标 true 会让用户选一个注定失败的模型。
 * @returns {Record<string, any>}
 */
export function staticModels() {
  /** @type {Array<{id: string, name: string, context: number, reasoning?: boolean}>} */
  const specs = [
    { id: "auto", name: "Auto", context: 200_000 },
    { id: "ultimate", name: "Ultimate", context: 1_000_000 },
    { id: "performance", name: "Performance", context: 1_000_000 },
    { id: "efficient", name: "Efficient", context: 200_000 },
    { id: "qmodel_38max", name: "Qwen3.8-Max", context: 180_000, reasoning: true },
    { id: "qfmodel", name: "Qwen3.8-Flash", context: 180_000, reasoning: true },
    { id: "qmodel_latest", name: "Qwen3.7-Max", context: 1_000_000, reasoning: true },
    { id: "qmodel", name: "Qwen3.7-Plus", context: 1_000_000, reasoning: true },
    { id: "kmodel_latest", name: "Kimi-K3", context: 180_000, reasoning: true },
    { id: "kmodel", name: "Kimi-K2.8-Preview", context: 180_000, reasoning: true },
    { id: "gmodel", name: "GLM-5.3", context: 180_000, reasoning: true },
    { id: "gfmodel", name: "GLM-5.3-Flash", context: 1_000_000, reasoning: true },
    { id: "dmodel", name: "DeepSeek-V4-Pro", context: 1_000_000, reasoning: true },
    { id: "dfmodel", name: "DeepSeek-Flash", context: 1_000_000, reasoning: true },
    { id: "mmodel", name: "MiniMax-M3", context: 1_000_000, reasoning: true },
  ]
  /** @type {Record<string, any>} */
  const out = {}
  for (const s of specs) {
    out[s.id] = configModel({
      id: s.id,
      name: s.name,
      context: s.context,
      // 上游每请求固定 8192（models.go MaxCompletionTokens），模板里 max_tokens=32768。
      output: 32_768,
      vision: false,
      tools: true,
      reasoning: Boolean(s.reasoning),
    })
  }
  return out
}