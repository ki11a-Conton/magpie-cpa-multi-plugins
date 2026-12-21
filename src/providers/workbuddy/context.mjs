// CodeBuddy / WorkBuddy 站点常量、区域判定与静态模型表。
//
// 一个 provider 覆盖三个 realm —— 它们**同一套协议、不同网关**，凭证不能串：
//
//   cn      https://copilot.tencent.com   (iss=codebuddy.cn)   CN 聊天 + 额度 + 签到
//   global  https://www.workbuddy.ai      (iss=workbuddy.ai)   同一套 API 的另一套 JWT
//   intl    https://www.codebuddy.ai      (iss=codebuddy.ai)   codebuddy-intl 合并进来的
//
// 依据：upstream/cpa-multi-plugins/plugins/workbuddy/main.go:78-106（常量）、
//       billing.go:19-66（三个 realm 的判定）、usage_config.go:434-453（平台头）。

import { configModel } from "../../core/models.mjs"

export const PROVIDER = "cpa-workbuddy"
export const PROVIDER_NAME = "CPA CodeBuddy"

/** 上游统一把第一个路径段当 OpenAI 兼容面：`{base}/chat/completions`。 */
export const API_BASE = "https://copilot.tencent.com/v2"

// 图标用 magpie 内置的社区图标（workbuddy-color.svg，yetone/magpie MIT），
// 以 data URI 内嵌；不依赖渲染时的网络。见 src/core/icons.mjs。
export { ICON_WORKBUDDY as ICON } from "../../core/icons.mjs"

/** token 有效期按上游 expiresIn 算；提前 10 分钟续。 */
export const REFRESH_LEAD_MS = 10 * 60_000

/** CLI 身份 UA（main.go:90）。聊天/登录都用它。 */
// 官方客户端版本串（identity_headers.go officialAppVersion/officialCLIVersion）。
//
// ⚠ 2026-12-21：官方桌面端自更新到 **5.13.2**，CLI 仍为 **2.185.0**（未变）。
//   逆向 5.13.2 的 app.asar + CLI bundle + 原生 TuringShieldSDK.dll：
//     · 聊天头族（CLI agent）与 5.13.1 逐字一致，只有 X-IDE-Version 漂到 5.13.2；
//       CLI 仍发送 X-Agent-Core: agent-cli / X-Agent-Runtime / X-Agent-Type，所以保留。
//     · 主进程（登录态/计费/签到/额度）新增 Turing 设备风控头 X-Device-Token，
//       由 native/turing-sdk（turing_sdk.node + TuringShieldSDK.dll）生成；
//       见 turing.mjs（复用本机 WorkBuddy 的 SDK，失败则省略）。
//   旧版本号 = 更新通道已不再分发的「陈旧客户端代次」，本身就是风控信号。
//   UA 形状不变：`WorkBuddy/{app} WorkBuddy/{app} CLI/{cli}`。
export const WB_APP_VERSION = "5.13.2"
export const WB_CLI_VERSION = "2.185.0"
/** 官方桌面客户端聊天 UA（buildVlmGatewayHeaders 的精确形状）。 */
export const OFFICIAL_CHAT_UA = `WorkBuddy/${WB_APP_VERSION} WorkBuddy/${WB_APP_VERSION} CLI/${WB_CLI_VERSION}`
/** growth/任务端点的桌面 UA（task_events.go growthDesktopUA，同步到 5.13.1/2.185.0）。 */
export const GROWTH_DESKTOP_UA = OFFICIAL_CHAT_UA
/** 登录/状态端点的基础 UA（main.go clientUA，这个**不**随桌面版漂移）。 */
export const CLIENT_UA = "CLI/2.108.1 CodeBuddy/2.108.1"

/** /v3/config 的目录 UA：IDE 身份给完整目录，CLI 身份给缩减表（models.go:667-692）。 */
export const V3_CONFIG_UA = "CodeBuddyIDE/4.12.0 CodeBuddy/4.12.0"
export const V3_CONFIG_CLI_UA = "CLI/2.63.2 CodeBuddy/2.63.2"

/** 三个 realm 的网关 + 计费座位（billing.go:146-162）。 */
export const REALMS = Object.freeze({
  cn: {
    name: "WorkBuddy CN (copilot.tencent.com)",
    base: "https://copilot.tencent.com",
    origin: "https://www.codebuddy.cn",
    domain: "copilot.tencent.com",
    billing: "https://www.codebuddy.cn",
  },
  global: {
    name: "WorkBuddy Global (workbuddy.ai)",
    base: "https://www.workbuddy.ai",
    origin: "https://www.workbuddy.ai",
    domain: "www.workbuddy.ai",
    billing: "https://www.workbuddy.ai",
  },
  intl: {
    name: "CodeBuddy Intl (codebuddy.ai)",
    base: "https://www.codebuddy.ai",
    origin: "https://www.codebuddy.ai",
    domain: "www.codebuddy.ai",
    billing: "https://www.codebuddy.ai",
  },
})

export const REGION_LABEL = Object.freeze({
  cn: "国内版 (codebuddy.cn)",
  global: "国际版 (workbuddy.ai)",
  intl: "海外版 (codebuddy.ai)",
})

/** 一个 realm 的网关基址。 */
export function baseFor(region) {
  return (REALMS[normalizeRegion(region)] ?? REALMS.cn).base
}

/** 规范化 realm 键；未知值退回 cn（历史凭证 domain 为空时同此）。 */
export function normalizeRegion(region) {
  const r = String(region ?? "").trim().toLowerCase()
  return r === "global" || r === "intl" ? r : "cn"
}

/**
 * 从 domain 推 realm（billing.go:21-54）。
 * @param {string} domain
 */
export function regionFromDomain(domain) {
  const d = String(domain ?? "").trim().toLowerCase()
  if (!d) return ""
  if (d === "workbuddy.ai" || d.endsWith(".workbuddy.ai")) return "global"
  if (d === "codebuddy.ai" || d.endsWith(".codebuddy.ai")) return "intl"
  return "cn"
}

/**
 * 账号所在的 realm：显式记录的 region 优先，其次 domain 嗅探，最后 cn。
 * @param {any} auth
 */
export function regionOf(auth) {
  const meta = auth?.metadata ?? {}
  const explicit = String(meta.region ?? "").trim().toLowerCase()
  if (explicit === "cn" || explicit === "global" || explicit === "intl") return explicit
  return regionFromDomain(meta.domain) || "cn"
}

/**
 * Global/Intl 两个网关会校验「首条消息必须是 system」，CN 不会。
 * @param {any} auth
 */
export function isGlobalish(auth) {
  const r = regionOf(auth)
  return r === "global" || r === "intl"
}

/**
 * 账号的登录平台（`ide` / `CLI`）。token 血统决定请求头族：
 * IDE 流程铸造的 token 用 IDE 头，CLI 的用 CLI 头（issue #36/#38 的错配教训）。
 * @param {any} auth
 */
export function platformOf(auth) {
  const p = String(auth?.metadata?.loginPlatform ?? "").trim()
  return p.toLowerCase() === "ide" ? "ide" : "CLI"
}

/**
 * config 钩子用的静态模型表（**未登录时唯一来源**）。
 *
 * ⚠ 源不变量：workbuddy 的 Go 侧 v0.9.33 起刻意**删掉了**手维护的静态目录
 *   （models.go:23-33：hy3 家族被上游下线后旧表还在广告，宿主直接 "unknown provider"）。
 *   但 magpie 的 config.models 必须有内容，所以这里保留一份**最小引导表**：
 *   只放 2026-09 起目录里仍被线上探测到的家族，且登录后一律被 `/v3/config`
 *   实时目录覆盖（见 models.mjs）。宁可少几个，也不放已下线的 hy3。
 *
 * 依据：models.go:23-26 的历史 roster 注释 + models_v3_test.go:61-90 的字段样本。
 */
export function staticModels() {
  // 2026-12 现役 CN 目录快照（mem.md 11-28 上游错误消息自带 + 12-17 目录元数据）：
  // 未登录时的引导表；登录后一律由 /v3/config 实时目录覆盖。
  // auto 与 hy4-preview 已下架（11102），不再广告；glm-5.4 已进 CN 目录。
  /** @type {Array<[string,string,number,number]>} */
  const rows = [
    ["deepseek-v4.1-flash", "DeepSeek V4.1 Flash", 1_000_000, 32_000],
    ["deepseek-v4-pro", "DeepSeek V4 Pro", 1_000_000, 32_000],
    ["glm-5.2", "GLM-5.2", 1_000_000, 32_000],
    ["glm-5.3", "GLM-5.3", 1_000_000, 32_000],
    ["glm-5.3-flash", "GLM-5.3 Flash", 1_000_000, 32_000],
    ["glm-5.4", "GLM-5.4", 1_000_000, 32_000],
    ["kimi-k3.1-pro", "Kimi K3.1 Pro", 200_000, 32_000],
    ["kimi-k3-1", "Kimi K3.1", 200_000, 32_000],
    ["kimi-k2.8-preview", "Kimi K2.8 Preview", 200_000, 32_000],
    ["minimax-m3.1-flash", "MiniMax M3.1 Flash", 200_000, 32_000],
    ["mimo-v2.6-pro", "MiMo V2.6 Pro", 200_000, 32_000],
    ["space-bunny", "Space Bunny", 200_000, 32_000],
    ["step-5-preview", "Step 5 Preview", 200_000, 32_000],
    ["fast-model", "Fast Model", 200_000, 32_000],
    ["balanced-model", "Balanced Model", 200_000, 32_000],
    ["deep-model", "Deep Model", 200_000, 32_000],
  ]
  /** @type {Record<string, any>} */
  const out = {}
  for (const [id, name, context, output] of rows) {
    out[id] = configModel({ id, name, context, output, tools: true, reasoning: true })
  }
  return out
}
