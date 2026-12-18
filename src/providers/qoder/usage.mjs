// 额度窗口 —— 积分池 + 套餐名。
//
// 移植自 upstream/cpa-multi-plugins/plugins/qoder/billing.go
// （fetchUserResource / summarizeQuotaResponse / fetchPaymentType）。
//
// 上游两个端点都是**业务平面**：plain Bearer（jt-/dt- 都收），不走 COSY 签名
// （billing.go:61-77），但带桌面客户端的 Cosy-ClientType / Cosy-Version 身份头。
//
// 形状映射（billing.go:244-274）：
//   userQuota   → 基础额度
//   addOnQuota  → 赠送/签到额度
//   两者相加    → 总计
// 每一对 (used, total) 都是「数量型」窗口 → 交给 core 的 usageWindow 算占比。

import { req, sleep } from "../../core/http.mjs"
import { usage } from "../../core/quota.mjs"
import { BILLING_CLIENT_TYPE, BILLING_CLIENT_VERSION, PATH_QUOTA_USAGE, PATH_USER_PLAN, regionOf, siteOf } from "./context.mjs"

/** 代理/网络层瞬时错误（EPROTO / ECONNRESET 等）可重试；HTTP 4xx/5xx 不重试。 */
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

/** 业务平面的公共头（billing.go billingHeaders）。 */
function billingHeaders(auth) {
  return {
    authorization: `Bearer ${String(auth?.access ?? "")}`,
    accept: "application/json",
    // 官方客户端在 billing 平面自称 Qoder（不是 QoderWork）
    "user-agent": "Qoder",
    "cosy-clienttype": BILLING_CLIENT_TYPE,
    "cosy-version": BILLING_CLIENT_VERSION,
  }
}

/** @param {unknown} v */
function num(v) {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

/** 一个配额池 → 一条数量型窗口；总量为 0 的池没有占比可言，丢掉。 */
function poolWindow(name, pool) {
  const total = num(pool?.total)
  const used = num(pool?.used)
  if (total <= 0) return undefined
  return { name, amount: Math.max(0, Math.min(used, total)), limit: total, unit: "积分" }
}

/** aside 只展示绝对数量；core/quota.mjs 明确禁止 aside + amount/limit。 */
function asidePoolWindow(name, pool) {
  const total = num(pool?.total)
  const used = num(pool?.used)
  if (total <= 0) return undefined
  return { name, aside: true, textOnly: true, display: `已用 ${used} / ${total} 积分` }
}

/**
 * `auth.usage()` 的实现。
 * @param {() => Promise<any>} getAuth
 * @returns {Promise<any>}
 */
export function usageHook() {
  return async (getAuth) => {
    const auth = await getAuth()
    if (!auth?.access) return { error: "尚未登录", windows: [] }

    const site = siteOf(regionOf(auth))
    const headers = billingHeaders(auth)

    /** @type {any} */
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

    /** @type {Array<any>} */
    const windows = []
    const base = poolWindow("基础额度", quota.userQuota)
    if (base) windows.push(base)
    const addon = poolWindow("赠送/签到额度", quota.addOnQuota)
    if (addon) windows.push(addon)

    // 专用资源包 / 组织共享池：有就给，没就跳过（billing.go:255-274）
    if (Array.isArray(quota.dedicatedResourcePackages)) {
      quota.dedicatedResourcePackages.forEach((pool, i) => {
        const w = asidePoolWindow(String(pool?.name ?? "").trim() || `专用资源包 ${i + 1}`, pool)
        // 专用包不参与路由：它不是「这个账号还能用多少」的主额度
        if (w) windows.push(w)
      })
    }
    const org = asidePoolWindow("组织共享额度", quota.orgResourcePackage ?? undefined)
    if (org) windows.push(org)

    if (windows.length === 0) {
      // 200 但所有池都是 0/缺失：Free 套餐常见（userQuota 0/0、isQuotaExceeded=true）。
      // 这不是额度接口坏了，明确说“账号额度为 0”，避免误报成接口错误。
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

    // 套餐名（billing.go fetchPaymentType）：拿不到就不写，不要编
    let plan
    try {
      const res = await reqRetry(site.openapi + PATH_USER_PLAN, { headers, timeoutMs: 10_000 })
      if (res.ok) {
        const p = res.json ?? {}
        plan = String(p.plan_tier_name ?? "").trim() || String(p.user_type ?? "").trim() || undefined
      }
    } catch {
      /* 套餐名拿不到不影响额度 */
    }

    // 只剩 aside 窗口时 core 会抛（它们不参与路由）——那种情况明确报错更诚实
    const routable = windows.filter((w) => w.aside !== true)
    if (routable.length === 0) {
      return { error: "只有专用/组织额度包，账号本身没有可路由的额度窗口", windows: [] }
    }

    return usage({ ...(plan ? { plan } : {}), windows })
  }
}

export const _internals = { billingHeaders, poolWindow }