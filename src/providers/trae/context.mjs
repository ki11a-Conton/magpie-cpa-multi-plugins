import { configModel } from "../../core/models.mjs"
import { ICON_TRAE } from "../../core/icons.mjs"

export const PROVIDER = "cpa-trae"
export const PROVIDER_NAME = "CPA Trae"
export const API_BASE = "https://trae-api-cn.mchost.guru/api/agent/v3"

export const ICON = ICON_TRAE

export const REFRESH_LEAD_MS = 10 * 60_000

export const VARIANT = Object.freeze({ cn: "cn", solo: "solo", intl: "intl" })

export const CN = Object.freeze({
  agentHost: "https://trae-api-cn.mchost.guru",
  ugHost: "https://api.trae.cn",
  oauthHost: "https://api.trae.com.cn",
  consoleHost: "https://www.trae.cn",
  appId: "6eefa01c-1036-4c7e-9ca5-d891f63bfcd8",

  ideVersion: "3.4.38",

  ugIdeVersion: "3.4.38",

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

export function clientIdFor(variant) {
  return variant === "solo" ? "en1oxy7wnw8j9n" : "ono9krqynydwx5"
}

export function functionFor(_variant) {
  return "solo_work_lite"
}

export function authFromFor(variant) {
  return variant === "solo" ? "solo" : "trae"
}

export function platformCodeFor(variant) {
  return variant === "solo" ? "SOLO_PC" : "IDE_PC"
}

export function deviceNameFor(variant) {
  return variant === "intl" ? "DESKTOP-CPAINTL" : "DESKTOP-CPASOLO"
}

export function variantOf(auth) {
  const meta = auth?.metadata ?? {}
  const explicit = String(meta.variant ?? "").trim().toLowerCase()
  if (explicit === "cn" || explicit === "solo" || explicit === "intl") return explicit
  const domain = String(meta.domain ?? "").toLowerCase()
  if (domain.includes("trae.ai") || domain.includes("marscode")) return "intl"
  return "cn"
}

export function isIntlModel(model) {
  const m = String(model ?? "").trim().toLowerCase()
  return m.endsWith("-intl") || m === "auto" || m === "work"
}

export function sanitizeModelName(model, variant) {
  let m = String(model ?? "").trim()
  if (variant === "solo") m = m.replace(/-solo$/, "")
  m = m.replace(/-intl$/, "")
  return m.trim()
}

export const DEFAULT_MODEL = "glm-5.2"

export function staticModels() {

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