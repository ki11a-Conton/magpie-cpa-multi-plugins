import { createRequire } from "node:module"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { regionOf } from "./context.mjs"

const require = createRequire(import.meta.url)
const REFRESH_AFTER_MS = 4 * 60_000
const FIRST_WAIT_MS = 2000
const FAIL_BACKOFF_MS = 30_000
const FALLBACK_CHANNEL_ID = 109144

let testTokenSource = null

const state = {
  sdk: null,
  sdkDir: "",
  channelId: FALLBACK_CHANNEL_ID,
  productName: "WorkBuddy",
  productVersion: "",
  productRealm: "",
  token: "",
  tokenAt: 0,
  inflight: null,
  nextRetryAt: 0,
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
    sdk.configure(install.channelId, install.productName, install.productVersion)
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

function startRefresh() {
  if (state.inflight) return state.inflight
  const sdk = ensureSdk()
  if (!sdk) return Promise.resolve("")
  const p = Promise.resolve()
    .then(() =>
      sdk.fetchDeviceToken({
        usingCachedMessage: true,
        includesOutdatedMessage: true,
        includesDeviceInfo: true,
        timeoutMs: 15_000,
      }),
    )
    .then((token) => {
      const t = typeof token === "string" ? token.trim() : ""
      if (t) {
        state.token = t
        state.tokenAt = Date.now()
        state.nextRetryAt = 0
      }
      return t
    })
    .catch(() => {
      state.nextRetryAt = Date.now() + FAIL_BACKOFF_MS
      return ""
    })
    .finally(() => {
      if (state.inflight === p) state.inflight = null
    })
  state.inflight = p
  return p
}

export async function turingDeviceToken() {
  if (testTokenSource) {
    if (state.token && Date.now() - state.tokenAt < REFRESH_AFTER_MS) return state.token
    const t = String((await testTokenSource()) ?? "").trim()
    if (t) {
      state.token = t
      state.tokenAt = Date.now()
    }
    return t
  }
  if (disabled()) return ""
  const now = Date.now()
  if (state.token) {

    if (now - state.tokenAt >= REFRESH_AFTER_MS && !state.inflight && now >= state.nextRetryAt) {
      void startRefresh()
    }
    return state.token
  }
  if (now < state.nextRetryAt) return ""
  const p = startRefresh()
  const timeout = new Promise((resolve) => setTimeout(() => resolve(""), FIRST_WAIT_MS))
  return Promise.race([p, timeout]).then((t) => (typeof t === "string" ? t : ""))
}

export async function withTuringDeviceToken(headers, auth) {
  if (!testTokenSource) {
    if (disabled()) return headers
    const sdk = ensureSdk()
    if (!sdk) return headers
    if (state.productRealm && regionOf(auth) !== state.productRealm) return headers
    if (!state.productRealm && regionOf(auth) !== "cn") return headers
  }
  const token = await turingDeviceToken()
  if (token) headers["x-device-token"] = token
  return headers
}

export function prefetchTuringDeviceToken() {
  if (!testTokenSource && disabled()) return
  void turingDeviceToken().catch(() => {})
}

export const _internals = {
  setTestTokenSource(fn) {
    testTokenSource = fn
  },
  reset() {
    state.sdk = null
    state.sdkDir = ""
    state.token = ""
    state.tokenAt = 0
    state.inflight = null
    state.nextRetryAt = 0
    testTokenSource = null
  },
}
