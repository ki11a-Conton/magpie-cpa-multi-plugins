import { createRequire } from "node:module"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { regionOf } from "./context.mjs"

const require = createRequire(import.meta.url)

const REFRESH_INTERVAL_MS = 5 * 60_000
const BASE_RETRY_DELAY_MS = 30_000
const MAX_RETRY_DELAY_MS = 5 * 60_000
const REQUEST_TIMEOUT_MS = 35_000
const FIRST_WAIT_MS = 5_000
const EMPTY_RESULT_ERROR = "-100004"
const CLIENT_FAILURE_ERROR = "-100005"
const TRUSTED_ERROR_DOMAIN = "WorkBuddyTuringSdk"
const ERROR_CODE_PATTERN = /^-?\d{1,10}$/
const ERROR_MAX_CHARS = 64
const DEVICE_TOKEN_HEADER = "x-device-token"
const DEVICE_TOKEN_ERROR_HEADER = "x-device-token-error"
const FALLBACK_CHANNEL_ID = 109144

let testTokenSource = null

const state = {
  sdk: null,
  sdkDir: "",
  channelId: FALLBACK_CHANNEL_ID,
  productName: "WorkBuddy",
  productVersion: "",
  productRealm: "",
  started: false,
  token: "",
  tokenAt: 0,
  error: "",
  consecutiveFailures: 0,
  inflight: null,
  firstSettled: null,
  markFirstSettled: null,
  firstWaitApplied: false,
  timer: null,
  lastLatencyMs: 0,
  lastFailureAt: 0,
  lastSuccessAt: 0,
}

function disabled() {
  if (testTokenSource) return false
  if (process.env.CPA_MULTI_TURING === "0" || process.env.CPA_MULTI_TURING === "off") return true

  if (process.env.NODE_TEST_CONTEXT) return true
  return false
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return null
  }
}

function readProductConfig(installDir) {
  const candidates = []
  for (const res of ["resources", "Resources"]) {
    candidates.push(
      join(installDir, res, "app.asar.unpacked", "cli", "product.json"),
      join(installDir, res, "app.asar.unpacked", "cli", "product.cloudhosted.json"),
      join(installDir, res, "app.asar.unpacked", "cli", "product.internal.json"),
    )
  }
  candidates.push(join(installDir, "app.asar.unpacked", "cli", "product.json"), join(installDir, "cli", "product.json"))
  for (const p of candidates) {
    const j = readJson(p)
    if (j) return j
  }
  return null
}

function realmOfProduct(product) {
  const ep = String(product?.endpoint ?? "")
  if (/workbuddy\.cn|codebuddy\.cn|copilot\.tencent\.com/i.test(ep)) return "cn"
  if (/workbuddy\.ai/i.test(ep)) return "global"
  if (/codebuddy\.ai/i.test(ep)) return "intl"
  return ""
}

function versionFromDir(dir) {
  const m = String(dir).replace(/\\/g, "/").match(/\/versions\/([^/]+)(?:\/|$)/)
  if (m && /^\d+\.\d+\.\d+/.test(m[1])) return m[1]
  return ""
}

function readFlatVersion(installDir) {
  for (const name of ["version", "resources/version"]) {
    try {
      const v = readFileSync(join(installDir, name), "utf8").trim()
      if (/^\d+\.\d+\.\d+/.test(v)) return v
    } catch {

    }
  }
  return ""
}

function sdkDirOf(installDir) {
  for (const res of ["resources", "Resources"]) {
    const p = join(installDir, res, "app.asar.unpacked", "native", "turing-sdk")
    if (existsSync(join(p, "index.cjs"))) return p
  }
  return join(installDir, "resources", "app.asar.unpacked", "native", "turing-sdk")
}

function installCandidates() {

  const out = []
  if (process.env.CPA_WORKBUDDY_DIR) {
    out.push({ dir: process.env.CPA_WORKBUDDY_DIR, version: versionFromDir(process.env.CPA_WORKBUDDY_DIR) })
  }
  const roots = []
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local")
    roots.push(join(local, "Programs", "WorkBuddy"), join(local, "WorkBuddy"))
    if (process.env.ProgramFiles) roots.push(join(process.env.ProgramFiles, "WorkBuddy"))
    if (process.env["ProgramFiles(x86)"]) roots.push(join(process.env["ProgramFiles(x86)"], "WorkBuddy"))
  } else if (process.platform === "darwin") {
    roots.push("/Applications/WorkBuddy.app/Contents", join(homedir(), "Applications", "WorkBuddy.app", "Contents"))
  } else {
    roots.push(join(homedir(), ".local", "share", "WorkBuddy"), "/opt/WorkBuddy")
  }
  for (const root of roots) {
    if (!existsSync(root)) continue

    const versions = join(root, "versions")
    if (existsSync(versions)) {
      for (const name of readdirSync(versions)) {
        if (name.startsWith(".")) continue
        out.push({ dir: join(versions, name), version: name })
      }
    }
    out.push({ dir: root, version: readFlatVersion(root) })
  }

  return out
    .filter((c) => existsSync(join(sdkDirOf(c.dir), "index.cjs")))
    .sort((a, b) => compareVersions(b.version, a.version))
}

function compareVersions(a, b) {
  const pa = String(a).split(/[.-]/).map((x) => Number(x) || 0)
  const pb = String(b).split(/[.-]/).map((x) => Number(x) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0)
  }
  return 0
}

function resolveInstall() {
  for (const cand of installCandidates()) {
    const sdkDir = sdkDirOf(cand.dir)
    const product = readProductConfig(cand.dir)
    const version = cand.version || readFlatVersion(cand.dir) || String(product?.version ?? "")
    if (!version) continue
    return {
      sdkDir,
      channelId: Number(product?.config?.turingSdk?.channelId) || FALLBACK_CHANNEL_ID,
      productName: String(product?.applicationName ?? product?.productName ?? "WorkBuddy"),
      productVersion: version,
      productRealm: realmOfProduct(product),
    }
  }
  return null
}

function loadSdk(install) {
  try {
    const sdk = require(install.sdkDir)
    if (!sdk?.isSupported?.()) return null
    sdk.configure(install.channelId, install.productName, install.productVersion, false)
    return sdk
  } catch {
    return null
  }
}

function ensureSdk() {
  if (state.sdk) return state.sdk
  const install = resolveInstall()
  if (!install) return null
  const sdk = loadSdk(install)
  if (!sdk) return null
  Object.assign(state, install, { sdk })
  return sdk
}

function normalizeDeviceRiskError(input) {
  if (input && typeof input === "object" && input.reason) return CLIENT_FAILURE_ERROR
  const code = input && typeof input === "object" ? input.code : undefined
  const domain = input && typeof input === "object" ? input.domain : undefined
  if (domain === TRUSTED_ERROR_DOMAIN && typeof code === "number" && Number.isInteger(code) && code !== 0) {
    return sanitizeDeviceRiskError(String(code))
  }
  return CLIENT_FAILURE_ERROR
}

function sanitizeDeviceRiskError(raw) {
  const value = String(raw ?? "").trim()
  return ERROR_CODE_PATTERN.test(value) ? value : CLIENT_FAILURE_ERROR
}

export function buildDeviceRiskHeaders(snapshot) {
  const token = String(snapshot?.token ?? "").replace(/[\r\n]/g, "").trim()
  if (token) return { [DEVICE_TOKEN_HEADER]: token }
  const error = String(snapshot?.error ?? "").replace(/[^\x20-\x7E]/g, "").trim().slice(0, ERROR_MAX_CHARS)
  if (error) return { [DEVICE_TOKEN_ERROR_HEADER]: error }
  return {}
}

function deviceRiskSnapshot() {
  if (state.token) return { token: state.token }
  if (state.error) return { error: state.error }
  return {}
}

function nextRetryDelay() {
  const exponent = Math.min(Math.max(state.consecutiveFailures - 1, 0), 16)
  return Math.min(BASE_RETRY_DELAY_MS * 2 ** exponent, MAX_RETRY_DELAY_MS)
}

function recordFailure(code) {
  state.error = code
  state.consecutiveFailures += 1
  state.lastFailureAt = Date.now()
}

function schedule(delayMs) {
  if (!state.started) return
  if (state.timer) clearTimeout(state.timer)
  state.timer = setTimeout(() => {
    state.timer = null
    if (state.started) void refreshDeviceToken()
  }, Math.max(0, delayMs))
  state.timer.unref?.()
}

async function fetchFromSdk() {
  const sdk = ensureSdk()
  if (!sdk) return { failed: CLIENT_FAILURE_ERROR }
  const token = await sdk.fetchDeviceToken({
    usingCachedMessage: true,
    includesOutdatedMessage: true,
    includesDeviceInfo: true,
    timeoutMs: REQUEST_TIMEOUT_MS,
  })
  return { token: typeof token === "string" ? token.trim() : "" }
}

async function fetchFromTestSource() {
  const token = await testTokenSource()
  return { token: typeof token === "string" ? token.trim() : "" }
}

async function fetchOnce() {
  const startedAt = Date.now()
  let nextDelay = REFRESH_INTERVAL_MS
  try {
    const result = testTokenSource ? await fetchFromTestSource() : await fetchFromSdk()
    if (result.failed) {
      recordFailure(result.failed)
      nextDelay = nextRetryDelay()
    } else if (!result.token) {
      recordFailure(EMPTY_RESULT_ERROR)
      nextDelay = nextRetryDelay()
    } else {
      state.token = result.token
      state.tokenAt = Date.now()
      state.error = ""
      state.consecutiveFailures = 0
      state.lastSuccessAt = state.tokenAt
    }
  } catch (err) {
    recordFailure(normalizeDeviceRiskError(err))
    nextDelay = nextRetryDelay()
  } finally {
    state.lastLatencyMs = Date.now() - startedAt
  }
  const settle = state.markFirstSettled
  state.markFirstSettled = null
  settle?.()
  schedule(nextDelay)
}

function refreshDeviceToken() {
  if (state.inflight) return state.inflight
  const task = fetchOnce().finally(() => {
    if (state.inflight === task) state.inflight = null
  })
  state.inflight = task
  return task
}

function ensureStarted() {
  if (state.started) return
  state.started = true
  state.firstWaitApplied = false
  state.firstSettled = new Promise((resolve) => {
    state.markFirstSettled = resolve
  })
  void refreshDeviceToken()
}

async function waitReady(timeoutMs) {
  if (!state.started || !state.firstSettled || state.firstWaitApplied) return
  state.firstWaitApplied = true
  let timer
  try {
    await Promise.race([
      state.firstSettled,
      new Promise((resolve) => {
        timer = setTimeout(resolve, Math.max(0, timeoutMs))
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function realmAllows(auth) {
  const realm = regionOf(auth)
  if (state.productRealm) return realm === state.productRealm
  return realm === "cn"
}

export async function turingDeviceToken() {
  if (disabled()) return ""
  if (!testTokenSource) ensureSdk()
  ensureStarted()
  if (Object.keys(deviceRiskSnapshot()).length === 0) await waitReady(FIRST_WAIT_MS)
  return state.token || ""
}

export async function withTuringDeviceToken(headers, auth) {
  if (!testTokenSource) {
    if (disabled()) return headers
    ensureSdk()
    if (!realmAllows(auth)) return headers
  }
  ensureStarted()
  if (Object.keys(deviceRiskSnapshot()).length === 0) await waitReady(FIRST_WAIT_MS)
  return Object.assign(headers, buildDeviceRiskHeaders(deviceRiskSnapshot()))
}

export function prefetchTuringDeviceToken() {
  if (!testTokenSource) {
    if (disabled()) return
    ensureSdk()
  }
  ensureStarted()
}

export const _internals = {
  setTestTokenSource(fn) {
    testTokenSource = fn
  },
  reset() {
    if (state.timer) clearTimeout(state.timer)
    state.sdk = null
    state.sdkDir = ""
    state.channelId = FALLBACK_CHANNEL_ID
    state.productName = "WorkBuddy"
    state.productVersion = ""
    state.productRealm = ""
    state.started = false
    state.token = ""
    state.tokenAt = 0
    state.error = ""
    state.consecutiveFailures = 0
    state.inflight = null
    state.firstSettled = null
    state.markFirstSettled = null
    state.firstWaitApplied = false
    state.timer = null
    state.lastLatencyMs = 0
    state.lastFailureAt = 0
    state.lastSuccessAt = 0
    testTokenSource = null
  },
  snapshot() {
    return {
      ...deviceRiskSnapshot(),
      started: state.started,
      firstWaitApplied: state.firstWaitApplied,
      consecutiveFailures: state.consecutiveFailures,
      lastLatencyMs: state.lastLatencyMs,
    }
  },
  buildDeviceRiskHeaders,
  refresh() {
    return refreshDeviceToken()
  },
  raw() {
    return {
      token: state.token,
      error: state.error,
      consecutiveFailures: state.consecutiveFailures,
      lastLatencyMs: state.lastLatencyMs,
      lastFailureAt: state.lastFailureAt,
      lastSuccessAt: state.lastSuccessAt,
      started: state.started,
      firstWaitApplied: state.firstWaitApplied,
    }
  },
}
