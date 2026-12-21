// Turing 设备风控 token（WorkBuddy 5.13.2 起）
//
// 依据 5.13.2 app.asar 的 main/turing-sdk.js + main/device-token.js + main/outbound-headers.js：
//   · 桌面端启动时加载 native/turing-sdk/build/Release/turing_sdk.node 与 TuringShieldSDK.dll
//   · configure(channelId, productName, productVersion)，channelId 来自 product.json 的
//     config.turingSdk.channelId（当前 109144），productVersion = 桌面端版本（5.13.2）
//   · fetchDeviceToken({usingCachedMessage:true, includesOutdatedMessage:true,
//     includesDeviceInfo:true, timeoutMs}) 返回 `v3:...` 设备 token（约 1.2KB）
//   · 通过 outbound headers provider 注入到官方域名（productManager endpoint / trusted
//     origins / Tencent signin）的请求：X-Device-Token；失败/超时按场景省略或写
//     X-Device-Token-Error（TIMEOUT / TURING_UNAVAILABLE …）
//
// 插件侧做法：复用用户本机安装的 WorkBuddy 里的 SDK（零 npm 依赖、不打包 DLL）；
// 找不到 WorkBuddy / SDK 加载失败 / 非对应 realm 时静默省略，请求照旧发出。
// token 是设备级的，按进程缓存 5 分钟，后台刷新；首次最多等 2 秒（与官方
// waitForInitialTuringDeviceToken 的 2000ms 预算一致）。

import { createRequire } from "node:module"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { regionOf } from "./context.mjs"

const require = createRequire(import.meta.url)
const TOKEN_TTL_MS = 5 * 60_000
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
  // node --test 子进程会自动带 NODE_TEST_CONTEXT；单测不要触发真实 SDK/网络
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

/** 从安装目录读取 product.json → channelId / productName / realm。 */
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
      /* not there */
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
  /** @type {{dir:string, version:string}[]} */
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
    // 版本化目录：<root>/versions/<x.y.z>/resources/...（5.13.x 的 Windows 布局）
    const versions = join(root, "versions")
    if (existsSync(versions)) {
      for (const name of readdirSync(versions)) {
        if (name.startsWith(".")) continue
        out.push({ dir: join(versions, name), version: name })
      }
    }
    out.push({ dir: root, version: readFlatVersion(root) })
  }
  // 新版本优先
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

/**
 * 取当前设备 token（可能等待最多 2 秒）；失败/未安装返回 ""。
 * @returns {Promise<string>}
 */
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
    // 有缓存就先返回；接近过期时后台刷新，不阻塞请求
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

/** 为 auth 对应的请求附加 X-Device-Token（realm 不匹配或不可用时原样返回）。 */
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

/** 启动时预热（不等结果）。 */
export function prefetchTuringDeviceToken() {
  if (!testTokenSource && disabled()) return
  void turingDeviceToken().catch(() => {})
}

/** 单测入口：设置假 token 源 / 重置缓存。 */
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
