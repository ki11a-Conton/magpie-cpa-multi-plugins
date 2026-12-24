import { LLM_SDK_UA_SUFFIX, ZCODE_APP_VERSION } from "./context.mjs"
import { release as osRelease } from "node:os"

function printable(value) {
  const v = String(value ?? "").trim()
  if (!v) return ""
  return /^[\x20-\x7e]+$/.test(v) ? v : ""
}

function orUnknown(v) {
  return v || "unknown"
}

function osReleaseSafe() {
  try {
    return String(osRelease() ?? "").trim()
  } catch {
    return ""
  }
}

export function osCategory(platform = process.platform) {
  if (platform === "darwin") return "macos"
  if (platform === "win32") return "windows"
  return "linux"
}

export function platformArch(platform = process.platform, arch = process.arch) {
  const p = platform === "win32" ? "windows" : platform
  return `${p}-${arch}`
}

export function releaseChannel(env = process.env) {
  return String(env.ZCODE_ENV ?? "").trim() === "test" ? "test" : "production"
}

export function identityConfig(overrides = {}) {
  return {
    appVersion: printable(overrides.appVersion) || ZCODE_APP_VERSION,
    sourceTitle: printable(overrides.sourceTitle) || "cli",
    referer: printable(overrides.referer) || "https://zcode.z.ai",
    language: printable(overrides.language) || "unknown",
    timezone: printable(overrides.timezone) || "unknown",
  }
}

export function llmIdentityHeaders(id, ctx = {}) {
  const platform = ctx.platform ?? process.platform
  const arch = ctx.arch ?? process.arch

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

export function contextIdentityHeaders(id, ctx = {}) {
  const platform = ctx.platform ?? process.platform
  const arch = ctx.arch ?? process.arch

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

export function withSdkUserAgent(headers) {
  const ua = headers["User-Agent"]
  if (ua) headers["User-Agent"] = `${ua} ${LLM_SDK_UA_SUFFIX}`
  return headers
}

export function traceHeaders(uuid = () => globalThis.crypto.randomUUID()) {
  return {
    "x-request-id": uuid(),
    "x-zcode-session-type": "main",
    "x-zcode-trace-id": uuid(),
    "x-query-id": uuid(),
    "x-session-id": uuid(),
  }
}