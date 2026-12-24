import { configModel } from "../../core/models.mjs"

export const PROVIDER = "cpa-qoder"
export const PROVIDER_NAME = "CPA Qoder"
export const SDK = "@ai-sdk/openai-compatible"

export const REGION_CN = "cn"
export const REGION_INTL = "intl"

export const REGIONS = {
  [REGION_CN]: {
    region: REGION_CN,
    domain: "qoder.com.cn",

    website: "https://qoder.cn",
    openapi: "https://openapi.qoder.com.cn",
    gateway: "https://gateway.qoder.com.cn",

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

export function normalizeRegion(value) {
  const v = String(value ?? "").trim().toLowerCase()
  if (v === REGION_INTL || v === "global") return REGION_INTL
  return REGION_CN
}

export function regionOf(auth) {
  const meta = auth?.metadata ?? {}
  if (String(meta.region ?? "").trim()) return normalizeRegion(meta.region)
  const domain = String(meta.domain ?? auth?.domain ?? "").toLowerCase()
  if (domain.includes("qoder.sh")) return REGION_INTL
  if (domain.includes("qoder.com") && !domain.includes("qoder.com.cn")) return REGION_INTL
  return REGION_CN
}

export function siteOf(region) {
  return REGIONS[normalizeRegion(region)] ?? REGIONS[REGION_CN]
}

export const CLIENT_ID = "732aef47-9cf2-46a2-95fe-4cebb5d0d1fa"

export const COSY_VERSION = "0.6.9"

export const QODER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
  "Qoder CN/0.6.9 Chrome/150.0.7871.250 Electron/43.8.4 Safari/537.36"

export const BILLING_CLIENT_TYPE = "10"
export const BILLING_CLIENT_VERSION = "0.6.9"

export const CHAT_PATH =
  "/algo/api/v2/service/pro/sse/agent_chat_generation?FetchKeys=llm_model_result&AgentId=agent_common&Encode=1"
export const MODELS_PATH = "/algo/api/v2/model/list?Encode=1"

export const PATH_JOB_TOKEN_EXCHANGE = "/api/v1/jobToken/exchange"
export const PATH_JOB_TOKEN_REFRESH = "/api/v1/jobToken/refresh"
export const PATH_DEVICE_TOKEN_REFRESH = "/api/v1/deviceToken/refresh"
export const PATH_DEVICE_TOKEN_POLL = "/api/v1/deviceToken/poll"
export const PATH_USERINFO = "/api/v1/userinfo"
export const PATH_QUOTA_USAGE = "/api/v2/quota/usage"
export const PATH_USER_PLAN = "/api/v2/user/plan"

export const PATH_DEVICE_SELECT = "/device/selectAccounts"
export const PATH_SIGN_IN = "/users/sign-in"

export const LOGIN_TTL_MS = 10 * 60_000

export const REFRESH_LEAD_MS = 30 * 60_000

export const DEFAULT_TOKEN_TTL_MS = 30 * 24 * 60 * 60_000

export function staticModels() {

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

  const out = {}
  for (const s of specs) {
    out[s.id] = configModel({
      id: s.id,
      name: s.name,
      context: s.context,

      output: 32_768,
      vision: false,
      tools: true,
      reasoning: Boolean(s.reasoning),
    })
  }
  return out
}