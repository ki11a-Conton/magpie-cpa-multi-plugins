import { req, sleep } from "../../core/http.mjs"
import { usage } from "../../core/quota.mjs"
import { BILLING_CLIENT_TYPE, BILLING_CLIENT_VERSION, PATH_QUOTA_USAGE, PATH_USER_PLAN, regionOf, siteOf } from "./context.mjs"

function isTransientNetworkError(err) {
  const s = `${err?.code ?? ""} ${err?.message ?? err}`.toLowerCase()
  return /eproto|econnreset|etimedout|econnrefused|eai_again|enotfound|econnaborted|socket connection was closed|tls handshake|fetch failed|timed out/.test(
    s,
  )
}

async function reqRetry(url, opts, tries = 3) {
  let last
  for (let i = 0; i < tries; i++) {
    try {
      return await req(url, opts)
    } catch (err) {
      last = err
      if (!isTransientNetworkError(err) || i === tries - 1) throw err
      await sleep(300 * (i + 1))
    }
  }
  throw last
}

function billingHeaders(auth) {
  return {
    authorization: `Bearer ${String(auth?.access ?? "")}`,
    accept: "application/json",

    "user-agent": "Qoder",
    "cosy-clienttype": BILLING_CLIENT_TYPE,
    "cosy-version": BILLING_CLIENT_VERSION,
  }
}

function num(v) {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

function poolWindow(name, pool) {
  const total = num(pool?.total)
  const used = num(pool?.used)
  if (total <= 0) return undefined
  return { name, amount: Math.max(0, Math.min(used, total)), limit: total, unit: "积分" }
}

function asidePoolWindow(name, pool) {
  const total = num(pool?.total)
  const used = num(pool?.used)
  if (total <= 0) return undefined
  return { name, aside: true, textOnly: true, display: `已用 ${used} / ${total} 积分` }
}

export function usageHook() {
  return async (getAuth) => {
    const auth = await getAuth()
    if (!auth?.access) return { error: "尚未登录", windows: [] }

    const site = siteOf(regionOf(auth))
    const headers = billingHeaders(auth)

    let quota
    try {
      const res = await reqRetry(site.openapi + PATH_QUOTA_USAGE, { headers, timeoutMs: 15_000 })
      if (!res.ok) {
        return { error: `额度接口返回 HTTP ${res.status}`, windows: [] }
      }
      quota = res.json ?? {}
    } catch (err) {
      return { error: `额度接口不可达：${err?.message ?? err}`, windows: [] }
    }

    const windows = []
    const base = poolWindow("基础额度", quota.userQuota)
    if (base) windows.push(base)
    const addon = poolWindow("赠送/签到额度", quota.addOnQuota)
    if (addon) windows.push(addon)

    if (Array.isArray(quota.dedicatedResourcePackages)) {
      quota.dedicatedResourcePackages.forEach((pool, i) => {
        const w = asidePoolWindow(String(pool?.name ?? "").trim() || `专用资源包 ${i + 1}`, pool)

        if (w) windows.push(w)
      })
    }
    const org = asidePoolWindow("组织共享额度", quota.orgResourcePackage ?? undefined)
    if (org) windows.push(org)

    if (windows.length === 0) {

      const uq = quota?.userQuota
      const zero =
        uq && num(uq.total) <= 0 && num(uq.used) <= 0 && !quota?.addOnQuota &&
        !(Array.isArray(quota?.dedicatedResourcePackages) && quota.dedicatedResourcePackages.length) &&
        !quota?.orgResourcePackage
      if (zero && quota?.isQuotaExceeded === true) {
        return {
          error:
            `该账号当前没有可用积分（Free 套餐：userQuota 0/0，isQuotaExceeded=true）——` +
            `额度接口正常，是账号本身额度为 0`,
          windows: [],
        }
      }
      return { error: "上游没有返回可读的积分池", windows: [] }
    }

    let plan
    try {
      const res = await reqRetry(site.openapi + PATH_USER_PLAN, { headers, timeoutMs: 10_000 })
      if (res.ok) {
        const p = res.json ?? {}
        plan = String(p.plan_tier_name ?? "").trim() || String(p.user_type ?? "").trim() || undefined
      }
    } catch {

    }

    const routable = windows.filter((w) => w.aside !== true)
    if (routable.length === 0) {
      return { error: "只有专用/组织额度包，账号本身没有可路由的额度窗口", windows: [] }
    }

    return usage({ ...(plan ? { plan } : {}), windows })
  }
}
