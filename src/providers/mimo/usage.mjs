import { LANE_COOKIE, buildCookieHeader, cookieLaneHeaders, keyLaneHeaders, usageEndpointBase } from "./context.mjs"
import { credentialOf } from "./loader.mjs"
import { mintCredential, PassTokenExpired } from "./exchange.mjs"
import { req } from "../../core/http.mjs"
import { usage } from "../../core/quota.mjs"

const fmtPercent = (p) => (Number.isFinite(p) ? (Math.round(p * 10) / 10).toString() : "")

function shortDate(d) {
  const s = String(d ?? "").trim()
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s.slice(5) : s
}

function headersFor(cred) {
  return cred.lane === LANE_COOKIE
    ? cookieLaneHeaders(buildCookieHeader(cred.cookies, cred.sid))
    : keyLaneHeaders(cred.sk)
}

async function readUsage(cred) {
  const base = usageEndpointBase(cred)
  const res = await req(`${base}/user/usage`, { headers: headersFor(cred), timeoutMs: 20_000 })
  if (res.status === 401 || res.status === 302) {
    const err = new Error(`usage HTTP ${res.status}`)
    err.status = res.status
    throw err
  }
  if (!res.ok) throw new Error(`usage HTTP ${res.status}`)
  const env = res.json
  if (!env || Number(env.code) !== 0) throw new Error(`usage code ${env?.code}: ${String(env?.message ?? "")}`)
  return { data: env.data ?? {}, status: res.status }
}

async function readSubscription(cred) {
  try {
    const base = usageEndpointBase(cred)
    const res = await req(`${base}/user/xiaomi/subscription/self`, { headers: headersFor(cred), timeoutMs: 15_000 })
    if (!res.ok) return undefined
    const env = res.json
    const current = env?.data?.current
    if (!current) return undefined
    return String(current.status ?? "").toUpperCase() === "ACTIVE" ? String(current.title ?? "").trim() || undefined : undefined
  } catch {
    return undefined
  }
}

export function usageHook() {
  return async (getAuth) => {
    const auth = await getAuth()
    const cred = credentialOf(auth)
    if (!cred.ready) return { error: "尚未登录 MiMo", windows: [] }

    let out
    try {
      out = await readUsage(cred)
    } catch (err) {

      if (cred.lane === LANE_COOKIE && (err?.status === 401 || err?.status === 302)) {
        try {
          await mintCredential(cred, { regionMode: "auto" })
          out = await readUsage(cred)
        } catch (retryErr) {
          const hint = retryErr instanceof PassTokenExpired ? "桌面登录态已失效，请重新导入" : String(retryErr?.message ?? retryErr)
          return { error: `读取 MiMo 额度失败：${hint}`, windows: [] }
        }
      } else {
        return { error: `读取 MiMo 额度失败：${String(err?.message ?? err)}`, windows: [] }
      }
    }

    const data = out?.data ?? {}
    const resetDate = data.resetDate
    if (resetDate === null || resetDate === undefined || String(resetDate).trim() === "") {

      return usage({ plan: cred.lane === LANE_COOKIE ? `MiMo · ${cred.region || "cn"}` : "MiMo · API Key", windows: [], error: "无有效订阅" })
    }

    const remaining = Number(data.percent)
    const plan = await readSubscription(cred)
    const planLabel = plan ?? (cred.lane === LANE_COOKIE ? `MiMo · ${String(cred.region || "cn").toUpperCase()}` : "MiMo · API Key")

    const windows = []
    if (Number.isFinite(remaining)) {
      windows.push({
        name: "MiMo 额度",
        used: Math.max(0, Math.min(100, 100 - remaining)),
        display: `余${fmtPercent(remaining)}% · 重置${shortDate(resetDate)}`,
        ...(Number.isFinite(Number(data.resetAt)) ? { resetsAt: Number(data.resetAt) } : {}),
      })
    } else {

      return usage({ plan: planLabel, windows: [], error: `上游没有给 MiMo 额度百分比（重置${shortDate(resetDate)}）` })
    }

    const resetsAt = Number.isFinite(Number(data.resetAt)) ? Number(data.resetAt) : undefined
    return usage({ plan: planLabel, windows, ...(resetsAt ? { until: resetsAt } : {}) })
  }
}