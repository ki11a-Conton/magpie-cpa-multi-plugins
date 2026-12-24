import { configModel } from "../../core/models.mjs"

export const PROVIDER = "cpa-zcode"
export const PROVIDER_NAME = "CPA ZCode"
export const SDK = "@ai-sdk/openai-compatible"

export const PROVIDER_ZAI = "zai"
export const PROVIDER_BIGMODEL = "bigmodel"

export const ZCODE_ORIGIN = "https://zcode.z.ai"
export const ZCODE_API = `${ZCODE_ORIGIN}/api/v1`

export const OPENAI_BASE = {
  [PROVIDER_ZAI]: "https://api.z.ai/api/coding/paas/v4",
  [PROVIDER_BIGMODEL]: "https://open.bigmodel.cn/api/coding/paas/v4",
}

export const PATH_OAUTH_CLI_INIT = "/oauth/cli/init"
export const PATH_OAUTH_CLI_POLL = "/oauth/cli/poll/"

export const PATH_AGENT_CONFIGS = "/api/v1/agent/configs"
export const PATH_SIGN_HANDSHAKE = "/api/paas/c1f3a7e2/v2/client"

export const PATH_BILLING_BALANCE = "/zcode-plan/billing/balance"

export const KEYRES_ZAI_BASE = "https://api.z.ai"
export const KEYRES_BIGMODEL_BASE = "https://bigmodel.cn"
export const CODING_PLAN_KEY_NAME = "zcode-api-key"
export const DEFAULT_ORG_MARKER = "默认机构"
export const DEFAULT_PROJ_MARKER = "默认项目"

export const ZCODE_APP_VERSION = "4.2.1"

export const LLM_SDK_UA_SUFFIX = "ai-sdk/anthropic/3.0.81"
export const ANTHROPIC_VERSION = "2023-06-01"

export const PLAN_CODING = "coding-plan"
export const PLAN_START = "start-plan"

export const REFRESH_LEAD_MS = 2 * 60_000

export function normalizeProvider(value) {
  const v = String(value ?? "").trim().toLowerCase()
  if (["bigmodel", "bigmodel.cn", "big_model", "zhipu", "glm"].includes(v)) return PROVIDER_BIGMODEL
  return PROVIDER_ZAI
}

export function normalizePlan(value) {
  const v = String(value ?? "").trim().toLowerCase()
  if (["start-plan", "start", "start_plan", "trial"].includes(v)) return PLAN_START
  return PLAN_CODING
}

export function providerOf(auth) {
  return normalizeProvider(auth?.metadata?.provider)
}

export function planOf(auth) {
  return normalizePlan(auth?.metadata?.plan)
}

export function baseFor(auth) {
  return OPENAI_BASE[providerOf(auth)] ?? OPENAI_BASE[PROVIDER_ZAI]
}

export function staticModels() {

  const specs = [
    { id: "glm-4.5-air", name: "GLM 4.5 Air", context: 131_072, output: 98_304 },
    { id: "glm-4.6", name: "GLM 4.6", context: 200_000, output: 131_072 },
    { id: "glm-4.6v", name: "GLM 4.6V", context: 131_072, output: 32_768, vision: true },
    { id: "glm-4.7", name: "GLM 4.7", context: 200_000, output: 131_072 },
    { id: "glm-5", name: "GLM 5", context: 200_000, output: 64_000 },
    { id: "glm-5-turbo", name: "GLM 5 Turbo", context: 200_000, output: 64_000 },
    { id: "glm-5v-turbo", name: "GLM 5V Turbo", context: 200_000, output: 131_072, vision: true },
    { id: "glm-5.1", name: "GLM 5.1", context: 200_000, output: 64_000 },
    { id: "glm-5.2", name: "GLM 5.2", context: 1_000_000, output: 128_000 },
    { id: "glm-5.3", name: "GLM 5.3", context: 1_000_000, output: 128_000 },
    { id: "glm-5.3-flash", name: "GLM 5.3 Flash", context: 1_000_000, output: 128_000 },

    { id: "glm-5.4", name: "GLM 5.4", context: 1_000_000, output: 128_000 },
  ]

  const out = {}
  for (const s of specs) {
    out[s.id] = configModel({
      id: s.id,
      name: s.name,
      context: s.context,
      output: s.output,
      vision: Boolean(s.vision),
      tools: true,
      reasoning: true,
    })
  }
  return out
}

export const START_PLAN_MODELS = new Set(["glm-5.3-flash", "glm-5.2", "glm-5-turbo"])