import { configModel } from "../../core/models.mjs"
import { ICON_WORKBUDDY } from "../../core/icons.mjs"

export const PROVIDER = "cpa-workbuddy"
export const PROVIDER_NAME = "CPA CodeBuddy"

export const API_BASE = "https://copilot.tencent.com/v2"

export const ICON = ICON_WORKBUDDY

export const REFRESH_LEAD_MS = 10 * 60_000

export const WB_APP_VERSION = "5.13.2"
export const WB_CLI_VERSION = "2.185.0"

export const OFFICIAL_CHAT_UA = `WorkBuddy/${WB_APP_VERSION} WorkBuddy/${WB_APP_VERSION} CLI/${WB_CLI_VERSION}`

export const GROWTH_DESKTOP_UA = OFFICIAL_CHAT_UA

export const CLIENT_UA = "CLI/2.108.1 CodeBuddy/2.108.1"

export const V3_CONFIG_UA = "CodeBuddyIDE/4.12.0 CodeBuddy/4.12.0"
export const V3_CONFIG_CLI_UA = "CLI/2.63.2 CodeBuddy/2.63.2"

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

export function baseFor(region) {
  return (REALMS[normalizeRegion(region)] ?? REALMS.cn).base
}

export function normalizeRegion(region) {
  const r = String(region ?? "").trim().toLowerCase()
  return r === "global" || r === "intl" ? r : "cn"
}

export function regionFromDomain(domain) {
  const d = String(domain ?? "").trim().toLowerCase()
  if (!d) return ""
  if (d === "workbuddy.ai" || d.endsWith(".workbuddy.ai")) return "global"
  if (d === "codebuddy.ai" || d.endsWith(".codebuddy.ai")) return "intl"
  return "cn"
}

export function regionOf(auth) {
  const meta = auth?.metadata ?? {}
  const explicit = String(meta.region ?? "").trim().toLowerCase()
  if (explicit === "cn" || explicit === "global" || explicit === "intl") return explicit
  return regionFromDomain(meta.domain) || "cn"
}

export function isGlobalish(auth) {
  const r = regionOf(auth)
  return r === "global" || r === "intl"
}

export function platformOf(auth) {
  const p = String(auth?.metadata?.loginPlatform ?? "").trim()
  return p.toLowerCase() === "ide" ? "ide" : "CLI"
}

export function staticModels() {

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

  const out = {}
  for (const [id, name, context, output] of rows) {
    out[id] = configModel({ id, name, context, output, tools: true, reasoning: true })
  }
  return out
}
