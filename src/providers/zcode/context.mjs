// ZCode（智谱 GLM 编码套餐）的站点常量与静态模型目录。
//
// 源：upstream/cpa-multi-plugins/plugins/zcode/{main.go,oauth.go,models.go,executor.go}
//
// 两个上游、同一套协议：
//   zai      → api.z.ai（国际）
//   bigmodel → open.bigmodel.cn（国内）
// 登录都在 zcode.z.ai 的中转 OAuth，凭据家族不同而已。

import { configModel } from "../../core/models.mjs"

// ── 身份 ─────────────────────────────────────────────────────────────────────
export const PROVIDER = "cpa-zcode"
export const PROVIDER_NAME = "CPA ZCode"
export const SDK = "@ai-sdk/openai-compatible"

// ── 上游 ─────────────────────────────────────────────────────────────────────
export const PROVIDER_ZAI = "zai"
export const PROVIDER_BIGMODEL = "bigmodel"

/** 登录 / 签名 / 账务平面的源站（signing.go signer / zcodeAPIBase）。 */
export const ZCODE_ORIGIN = "https://zcode.z.ai"
export const ZCODE_API = `${ZCODE_ORIGIN}/api/v1`

/** coding-plan 的 OpenAI 兼容网关（executor.go chatEndpointFor）。 */
export const OPENAI_BASE = {
  [PROVIDER_ZAI]: "https://api.z.ai/api/coding/paas/v4",
  [PROVIDER_BIGMODEL]: "https://open.bigmodel.cn/api/coding/paas/v4",
}

// 登录（oauth.go）
export const PATH_OAUTH_CLI_INIT = "/oauth/cli/init"
export const PATH_OAUTH_CLI_POLL = "/oauth/cli/poll/"
// 签名门禁与握手（signing.go）
export const PATH_AGENT_CONFIGS = "/api/v1/agent/configs"
export const PATH_SIGN_HANDSHAKE = "/api/paas/c1f3a7e2/v2/client"
// 账务（quota.go）
export const PATH_BILLING_BALANCE = "/zcode-plan/billing/balance"

/** KeyResolver 业务链（auth_keyres.go）。 */
export const KEYRES_ZAI_BASE = "https://api.z.ai"
export const KEYRES_BIGMODEL_BASE = "https://bigmodel.cn"
export const CODING_PLAN_KEY_NAME = "zcode-api-key"
export const DEFAULT_ORG_MARKER = "默认机构"
export const DEFAULT_PROJ_MARKER = "默认项目"

/** 桌面端版本（identity 头声称的版本；oauth.go zcodeAppVersion）。
 *
 * ⚠ 这是两道**软版本门**的开关，必须跟着官方客户端走：
 *
 *   ① 活动可见性（dj 的 zcode-claim-notes.md 实测）：3.14.0 / 3.16.3 时
 *      marketing/touch 与 billing/preview 恒空（看不到任何领取活动），≥ 3.18.2 才返回列表。
 *
 *   ② 空确认包（dj 2026-11-28 实测，zcode 0.4.0）：官方 4.0.0（11-23 发布）
 *      之后，网关对旧版号的请求回 HTTP 200 + {"code":0,"msg":""} —— 没有 content、
 *      没有 usage，表现为「调用成功但回答为空」。同一账号同一文案：
 *        3.17.2 → EMPTY-ACK（2/2）
 *        4.0.0  → 完整 message，content 正常（2/2）
 *
 * 所以这里从 3.18.2 升到 4.0.0（dj 0.4.0 的同一个决定）。
 * 2026-12-04: 4.0.0 → 4.1.2（官方客户端 4.1.2.11125）。
 * 2026-12-16: 4.1.2 → 4.2.1（官方客户端 12-14 自更新 4.2.1.11467）。
 */
export const ZCODE_APP_VERSION = "4.2.1"
/** LLM 请求 UA 追加的 SDK 后缀（identity.go llmSDKUserAgentSuffix）。 */
export const LLM_SDK_UA_SUFFIX = "ai-sdk/anthropic/3.0.81"
export const ANTHROPIC_VERSION = "2023-06-01"

export const PLAN_CODING = "coding-plan"
export const PLAN_START = "start-plan"

/** 提前续期：plan JWT 没有 exp，永不刷新，所以这个值只是形式上的（见 refresh.mjs）。 */
// 项目访问令牌（z.ai CLI 4.0+ 的替代凭据）会在 expiresAt 过期；社区实现
// 提前 2 分钟续期。永久 API Key 的 expires=0，不受这个提前量影响。
export const REFRESH_LEAD_MS = 2 * 60_000

/** 把任意拼写归一成 zai / bigmodel（oauth.go normalizeProvider）。 */
export function normalizeProvider(value) {
  const v = String(value ?? "").trim().toLowerCase()
  if (["bigmodel", "bigmodel.cn", "big_model", "zhipu", "glm"].includes(v)) return PROVIDER_BIGMODEL
  return PROVIDER_ZAI
}

/** 把任意拼写归一成 coding-plan / start-plan（oauth.go normalizePlan）。 */
export function normalizePlan(value) {
  const v = String(value ?? "").trim().toLowerCase()
  if (["start-plan", "start", "start_plan", "trial"].includes(v)) return PLAN_START
  return PLAN_CODING
}

/** 账号的上游（默认 zai）。 */
export function providerOf(auth) {
  return normalizeProvider(auth?.metadata?.provider)
}

/** 账号的套餐平面。 */
export function planOf(auth) {
  return normalizePlan(auth?.metadata?.plan)
}

/** 该账号的 OpenAI 兼容 base。 */
export function baseFor(auth) {
  return OPENAI_BASE[providerOf(auth)] ?? OPENAI_BASE[PROVIDER_ZAI]
}

/**
 * 静态模型目录（models.go zcodeModels，逐个字段照抄）。
 *
 * glm-4.6v / glm-5v-turbo 是视觉模型（`vision: true`）；其余纯文本。
 * @returns {Record<string, any>}
 */
export function staticModels() {
  /** @type {Array<{id: string, name: string, context: number, output: number, vision?: boolean}>} */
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
    // 2026-12-04：GLM-5.4 加回目录（1204 期活动发的是 GLM-5.4 1 亿，且目录条目用
    // OwnedBy 标明归属，只通过 zai- 前缀别名暴露；不再和 workbuddy 抢裸名）。
    // 只有持有 5.4 权益的账号能用，其余回 1005。
    { id: "glm-5.4", name: "GLM 5.4", context: 1_000_000, output: 128_000 },
  ]
  /** @type {Record<string, any>} */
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

/** start-plan 网关实际服务的模型（anthropic.go startPlanModelIDs）。 */
export const START_PLAN_MODELS = new Set(["glm-5.3-flash", "glm-5.2", "glm-5-turbo"])