// 额度：积分池 + 快请求次数。
//
// CN/SOLO：`POST https://api.trae.cn/trae/api/v2/pay/ide_user_ent_usage`
// Intl：   `POST https://grow-normal.trae.ai/trae/api/v1/pay/ide_user_ent_usage`
//
// 口径（官方 Web main.js cashier + upstream/client.go:1116-1184 CreditsPoolUsage）：
//   积分池余额 = Σ max(credits_limit − credits_amount, 0)
//   任一 credits_limit = −1 → 整体不限
//   可见性过滤：product_type=3（PROMO_CODE）/ is_hide / status=3 的包不算
//
// ⚠ 这是「积分池」，与签到钱包（checkin_credits.status 的 credits）是两笔钱，
//   别混在一起报；卡片上分开写。
// ⚠ 快请求额度是次数型，limit 含 −1（全局无限）。

import { usage as buildUsage } from "../../core/quota.mjs"
import { CN, INTL, variantOf } from "./context.mjs"
import { intlPayHeaders, ugHeaders } from "./headers.mjs"

const TIMEOUT_MS = 20_000
const CACHE_MS = 60_000
const CACHE = new Map()

function num(v) {
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

/** 社区口径的 paid plan product_type（Free 0 不算 paid；Express/Ultra/Pro+/Pro/Lite 算）。 */
const PAID_PLAN_TYPES = new Set([100, 6, 4, 1, 8])

/** 上游时间字段：秒/毫秒时间戳或 ISO/`YYYY-MM-DD HH:MM:SS` → 毫秒（读不出则 0）。 */
function whenOf(v) {
  if (v == null || v === "") return 0
  if (typeof v === "number") {
    if (!Number.isFinite(v) || v <= 0) return 0
    return v < 1e12 ? v * 1000 : v
  }
  const s = String(v).trim()
  if (!s) return 0
  if (/^\d+(?:\.\d+)?$/.test(s)) return whenOf(Number(s))
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) return Date.parse(s.replace(" ", "T") + "+08:00") || 0
  return Date.parse(s) || 0
}

/** 过滤掉不可见的包（product_type=3 / is_hide / status=3）。 */
export function visiblePacks(json) {
  const list = json?.user_entitlement_pack_list ?? json?.data?.user_entitlement_pack_list ?? json?.Data?.UserEntitlementPackList
  if (!Array.isArray(list)) return []
  return list.filter((p) => {
    const info = p?.entitlement_base_info ?? {}
    if (Number(info.product_type ?? 0) === 3) return false
    if (info.is_hide === true) return false
    if (Number(info.status ?? -1) === 3) return false
    return true
  })
}

/** EffectiveQuota：第一层带任一已知字段的 quota 整层生效，不跨层拼字段。 */
function effectiveQuota(info) {
  const base = info?.quota ?? {}
  const subscription = info?.product_extra?.subscription_extra?.quota ?? {}
  const packageExtra = info?.product_extra?.package_extra?.quota ?? {}
  const known = ["basic_usage_limit", "bonus_usage_limit", "premium_model_fast_request_limit", "credits_limit"]
  const hasAny = (q) => known.some((key) => q?.[key] !== undefined && q?.[key] !== null)
  if (hasAny(base)) return base
  if (hasAny(subscription)) return subscription
  return packageExtra
}

/** 单个包的 quota/usage 数字对（两代字段名都认）。 */
function packNumbers(p) {
  const info = p?.entitlement_base_info ?? {}
  const q = effectiveQuota(info)
  const u = p?.usage ?? {}
  return {
    creditsLimit: num(q.credits_limit),
    creditsAmount: num(u.credits_amount) ?? 0,
    fastLimit: num(q.premium_model_fast_request_limit),
    fastUsed: num(u.premium_model_fast_amount) ?? 0,
  }
}

/**
 * 积分池 + 快请求汇总（upstream/client.go:1064-1184 的合并口径）。
 * @param {any} json
 */
export function summarize(json) {
  const packs = visiblePacks(json)
  const creditsBilling = Boolean(json?.is_credits_billing ?? json?.data?.is_credits_billing)
  const now = Date.now()

  let limit = 0
  let used = 0
  let unknownLimit = false
  let unlimited = false
  let fastLimit = 0
  let fastUsed = 0
  let fastSeen = false
  let free = false
  let soonest = 0
  let lapsing = 0

  for (const p of packs) {
    const n = packNumbers(p)
    const info = p?.entitlement_base_info ?? {}
    if (n.creditsLimit === undefined) unknownLimit = true
    else if (n.creditsLimit === -1) unlimited = true
    else {
      limit += n.creditsLimit
      used += Math.min(n.creditsAmount, n.creditsLimit)
    }
    if (n.fastLimit !== undefined) {
      fastSeen = true
      if (n.fastLimit === -1) {
        fastLimit = -1
      } else if (fastLimit !== -1) {
        fastLimit += n.fastLimit
      }
    }
    fastUsed += n.fastUsed

    // 社区 credits() 的 free / until / lapsing：
    // 有剩余且未过期的包中，charge_amount=0 且不是付费套餐的 → free；
    // 最早到期的包决定 resetsAt/runsOut（积分到期就消失）。
    const left = n.creditsLimit === -1 || (n.creditsLimit > 0 && n.creditsAmount < n.creditsLimit)
    const end = whenOf(info.end_time ?? info.expire_time ?? p?.end_time ?? p?.expire_time)
    if (!(end && end > now && left)) continue
    if (
      n.creditsLimit > 0 &&
      info.charge_amount !== undefined &&
      info.charge_amount !== null &&
      Number(info.charge_amount) === 0 &&
      !PAID_PLAN_TYPES.has(Number(info.product_type))
    ) {
      free = true
    }
    const rest = n.creditsLimit === -1 ? 0 : Math.max(0, n.creditsLimit - Math.max(0, n.creditsAmount))
    if (!soonest || end < soonest) {
      soonest = end
      lapsing = rest
    } else if (end === soonest) lapsing += rest
  }

  return { packs: packs.length, creditsBilling, limit, used, unknownLimit, unlimited, fastLimit, fastUsed, fastSeen, free, until: soonest, lapsing }
}

async function fetchUsage(auth) {
  const variant = variantOf(auth)
  const intl = variant === "intl"
  const url = intl ? `${INTL.payBase}${INTL.epEntUsage}` : `${CN.ugHost}${CN.epEntUsage}`
  const headers = intl ? intlPayHeaders(auth) : ugHeaders(auth, variant)
  const res = await fetch(url, {
    method: "POST",
    headers,
    // 社区 trae 0.2.76 的请求体；require_usage 让 pack.usage 带上已用积分
    body: JSON.stringify({ require_usage: true, req_source: 0 }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const text = await res.text()
  if (res.status === 401 || res.status === 403) {
    throw Object.assign(new Error(`额度接口拒绝（HTTP ${res.status}）——登录态可能已失效`), { status: res.status })
  }
  if (!res.ok) throw new Error(`额度接口 HTTP ${res.status}：${text.slice(0, 160)}`)
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`额度接口返回的不是 JSON：${text.slice(0, 160)}`)
  }
}

const fmt = (n) => Number(n).toLocaleString("en-US")

export function usageHook() {
  return async (getAuth) => {
    const auth = await getAuth()
    if (!auth?.access) return { error: "尚未登录 Trae", windows: [] }
    const variant = variantOf(auth)
    const uid = String(auth?.metadata?.uid ?? "anon")
    const key = `${variant}:${uid}`

    const hit = CACHE.get(key)
    const now = Date.now()
    /** @type {any} */
    let s
    if (hit && now - hit.at < CACHE_MS) {
      s = hit.value
    } else {
      try {
        s = summarize(await fetchUsage(auth))
        CACHE.set(key, { at: now, value: s })
      } catch (err) {
        return { error: `读取 Trae 额度失败：${err?.message ?? err}`, windows: [] }
      }
    }

    /** @type {any[]} */
    const windows = []
    if (s.unlimited) {
      windows.push({ name: "积分池", textOnly: true, display: "不限量（上游返回 -1）" })
    } else if (s.limit > 0) {
      windows.push({
        name: "积分池",
        amount: s.used,
        limit: s.limit,
        unit: "credits",
        display: `剩余 ${fmt(Math.max(0, s.limit - s.used))} / 共 ${fmt(s.limit)}`,
        ...(s.until ? { resetsAt: new Date(s.until).toISOString() } : {}),
        ...(s.until && s.lapsing > 0 ? { runsOutAt: new Date(s.until).toISOString(), runsOut: s.lapsing } : {}),
        ...(s.free ? { free: true } : {}),
      })
    }

    if (s.fastSeen) {
      if (s.fastLimit === -1) {
        windows.push({ name: "快请求", textOnly: true, display: `不限次（已用 ${fmt(s.fastUsed)} 次）` })
      } else if (s.fastLimit > 0) {
        windows.push({
          name: "快请求",
          amount: Math.min(s.fastUsed, s.fastLimit),
          limit: s.fastLimit,
          unit: "次",
          display: `已用 ${fmt(s.fastUsed)} / ${fmt(s.fastLimit)} 次`,
        })
      }
    }

    if (!windows.length) {
      return {
        error:
          `上游没有返回可读的额度（资源包 ${s.packs} 个${s.unknownLimit ? "，缺少 credits_limit" : ""}）——` +
          `该账号可能还没有积分套餐，或计费口径变了`,
        windows: [],
      }
    }

    // 全是 textOnly（不限量）时不能造占比窗口，但 usage() 需要至少一条可路由窗口；
    // 这种情况下给 error 说明，让卡片保留文字而不进路由。
    if (!windows.some((w) => w.textOnly !== true)) {
      const text = windows.map((w) => `${w.name}：${w.display}`).join("；")
      return { plan: "Trae 积分", error: `额度不限量，无占比可算（${text}）`, windows: [] }
    }

    return buildUsage({ plan: "Trae 积分", windows })
  }
}

/** 测试用：清缓存。 */
export function clearUsageCache() {
  CACHE.clear()
}