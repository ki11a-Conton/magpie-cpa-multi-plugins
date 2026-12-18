// ZCode 桌面客户端的「身份头」——两套，别混用。
//
// 移植自 upstream/cpa-multi-plugins/plugins/zcode/identity.go
//
//   g6n（buildLlmIdentityHeaders）  LLM 推理请求 + 签名门禁探针
//       带 X-ZCode-Agent: glm（内联），**没有** X-Device-Mid
//   TV （buildContextIdentityHeaders）账务/控制面
//       没有 X-ZCode-Agent，可选 X-Device-Mid 在最后
//
// 混用的后果不是报错而是**静默降级**：账务平面缺 X-Device-Mid 会让活动网关回
// biz 3001「参数错误」（quota.go:8-12 的实测结论）；推理平面带上它则是一个官方
// 客户端从不产生的指纹。

import { LLM_SDK_UA_SUFFIX, ZCODE_APP_VERSION } from "./context.mjs"
import { release as osRelease } from "node:os"

/** 值必须是可打印 ASCII，否则整个头丢掉（identity.go normalizePrintableHeaderValue）。 */
function printable(value) {
  const v = String(value ?? "").trim()
  if (!v) return ""
  return /^[\x20-\x7e]+$/.test(v) ? v : ""
}

function orUnknown(v) {
  return v || "unknown"
}

/** 源 osRelease()：尽量给出内核版本（Windows 为 10.0.xxxxx 形状；失败就不发）。 */
function osReleaseSafe() {
  try {
    return String(osRelease() ?? "").trim()
  } catch {
    return ""
  }
}

/** Go 的 runtime.GOOS 对应物。 */
export function osCategory(platform = process.platform) {
  if (platform === "darwin") return "macos"
  if (platform === "win32") return "windows"
  return "linux"
}

/** `${platform}-${arch}`（identity.go platformArch）。 */
export function platformArch(platform = process.platform, arch = process.arch) {
  const p = platform === "win32" ? "windows" : platform
  return `${p}-${arch}`
}

/** ZCODE_ENV=test → "test"，否则 "production"。 */
export function releaseChannel(env = process.env) {
  return String(env.ZCODE_ENV ?? "").trim() === "test" ? "test" : "production"
}

/**
 * 身份快照：配置覆盖 → 固定默认。
 * @param {{ appVersion?: string, language?: string, timezone?: string, referer?: string, sourceTitle?: string }} [overrides]
 */
export function identityConfig(overrides = {}) {
  return {
    appVersion: printable(overrides.appVersion) || ZCODE_APP_VERSION,
    sourceTitle: printable(overrides.sourceTitle) || "cli",
    referer: printable(overrides.referer) || "https://zcode.z.ai",
    language: printable(overrides.language) || "unknown",
    timezone: printable(overrides.timezone) || "unknown",
  }
}

/**
 * g6n —— 推理请求与门禁探针的头集。
 * @param {ReturnType<typeof identityConfig>} id
 * @param {{ platform?: string, arch?: string, env?: any }} [ctx]
 * @returns {Record<string, string>}
 */
export function llmIdentityHeaders(id, ctx = {}) {
  const platform = ctx.platform ?? process.platform
  const arch = ctx.arch ?? process.arch
  /** @type {Record<string, string>} */
  const h = {
    "HTTP-Referer": id.referer,
    "User-Agent": `ZCode/${orUnknown(id.appVersion)}`,
    "X-Title": `Z Code@${id.sourceTitle}`,
    "X-Release-Channel": releaseChannel(ctx.env ?? process.env),
    "X-Client-Language": id.language,
    "X-Client-Timezone": id.timezone,
    "X-ZCode-Agent": "glm",
    "X-Os-Category": osCategory(platform),
  }
  if (id.appVersion) h["X-ZCode-App-Version"] = id.appVersion
  h["X-Platform"] = platformArch(platform, arch)
  const rel = osReleaseSafe()
  if (rel) h["X-Os-Version"] = rel
  return h
}

/**
 * TV —— 控制面（账务 / 路由）的头集。X-ZCode-Agent 不在这里。
 * @param {ReturnType<typeof identityConfig>} id
 * @param {{ platform?: string, arch?: string, env?: any, deviceMid?: string }} [ctx]
 * @returns {Record<string, string>}
 */
export function contextIdentityHeaders(id, ctx = {}) {
  const platform = ctx.platform ?? process.platform
  const arch = ctx.arch ?? process.arch
  /** @type {Record<string, string>} */
  const h = {
    "User-Agent": `ZCode/${orUnknown(id.appVersion)}`,
    "HTTP-Referer": id.referer,
    "X-Title": `Z Code@${id.sourceTitle}`,
    "X-Client-Language": id.language,
    "X-Client-Timezone": id.timezone,
  }
  if (id.appVersion) h["X-ZCode-App-Version"] = id.appVersion
  h["X-Platform"] = platformArch(platform, arch)
  h["X-Os-Category"] = osCategory(platform)
  const rel = osReleaseSafe()
  if (rel) h["X-Os-Version"] = rel
  const dm = printable(ctx.deviceMid)
  if (dm) h["X-Device-Mid"] = dm
  return h
}

/**
 * LLM 请求的 UA：`ZCode/{ver} ai-sdk/anthropic/3.0.81`。
 * @param {Record<string, string>} headers 会被就地读取
 */
export function withSdkUserAgent(headers) {
  const ua = headers["User-Agent"]
  if (ua) headers["User-Agent"] = `${ua} ${LLM_SDK_UA_SUFFIX}`
  return headers
}

/**
 * 推理请求的 trace 头（executor.go applyTraceHeaders）。
 * 五个 UUID；编码面靠它们做归因，缺一个上游照样回，但日志对不上。
 * @param {() => string} [uuid]
 */
export function traceHeaders(uuid = () => globalThis.crypto.randomUUID()) {
  return {
    "x-request-id": uuid(),
    "x-zcode-session-type": "main",
    "x-zcode-trace-id": uuid(),
    "x-query-id": uuid(),
    "x-session-id": uuid(),
  }
}