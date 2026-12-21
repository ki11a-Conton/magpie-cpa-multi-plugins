// 额度：主路径对齐社区 `@magpie-community/opencode-workbuddy-auth`（MIT）的
// `/billing/meter/get-user-resource-summary`（注意：该 meter 没有 `/v2` 前缀）：
//   · 一次性返回资源包汇总 + CreditGroups（plan_base / plan_bonus / addon / benefit …）；
//   · plan_base / 基础套餐积分归 "Credits"，其余（赠送/活动/充值）归 "Extra credits"；
//   · 两者都有时再给一条 "Total credits" 作为真正参与路由的总窗口（前两条 aside）。
// 旧的 `/v2/billing/meter/get-user-resource`（资源包明细）保留为降级路径。
//
// 归因：社区包 MIT，市场包名 @magpie-community/opencode-workbuddy-auth@0.2.75
// （repository magpie-community/plugins packages/workbuddy，见 NOTICE.md）。
//
// ⚠ magpie 的窗口规则（core/quota.mjs）：`used` 是**百分比**，数量型给
//   `amount`+`limit` 让它自己算；aside 窗口不能同时给 amount/limit，
//   所以拆分出的 Credits / Extra credits 只带 used+display，真正路由走 Total。

import { usage as buildUsage } from "../../core/quota.mjs"
import { REALMS, regionOf } from "./context.mjs"
import { billingHeaders } from "./headers.mjs"
import { withTuringDeviceToken } from "./turing.mjs"

const CACHE_MS = 60_000
const TIMEOUT_MS = 20_000
const SUMMARY_PATH = "/billing/meter/get-user-resource-summary"
const ENTERPRISE_PATH = "/billing/meter/get-enterprise-user-usage"
const LEGACY_PATH = "/v2/billing/meter/get-user-resource"
/** 每个账号一份读数缓存：宿主会频繁读卡片，别把计费接口打成限流。 */
const CACHE = new Map()

function pad(n) {
  return String(n).padStart(2, "0")
}

/** 上游要的是 `YYYY-MM-DD HH:MM:SS`（本地时间口径，billing.go:554）。 */
function fmt(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(
    date.getMinutes(),
  )}:${pad(date.getSeconds())}`
}

const num = (v) => {
  if (v == null || v === "") return 0
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}
const compact = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0+$/, "").replace(/\.$/, ""))
const percent = (used, total) => (total > 0 ? Math.round(Math.max(0, Math.min(100, (used / total) * 100)) * 100) / 100 : 0)

/** 社区包的 PLAN_CODES（WorkBuddy 客户端 resolveCreditGroup 的 planBase 口径）。 */
const CODE = (n, s) => `TCACA_code_${n}_${s}`
const PLAN_CODES = new Set([
  CODE("002", "AkiJS3ZHF5"),
  CODE("005", "maRGyrHhw1"),
  CODE("003", "FAnt7lcmRT"),
  CODE("023", "4xbGhMrE6q"),
  CODE("026", "BaESVICNoi"),
  CODE("027", "0FCGVA6vSa"),
  CODE("043", "6oIkxT7Z0S"),
  CODE("035", "ArVxJcGDsm"),
  CODE("039", "KRcQj7wUat"),
  CODE("040", "mi9rCYg46x"),
])
const FREE_MON = CODE("008", "cfWoLwvjU4")

function hasTotal(p) {
  return p?.CycleTotalCapacity != null && p.CycleTotalCapacity !== ""
}

function bucketOf(p) {
  const total = num(p?.CycleTotalCapacity)
  const used =
    p?.CycleUsedCapacity != null && p.CycleUsedCapacity !== ""
      ? num(p.CycleUsedCapacity)
      : Math.max(0, total - num(p?.CycleRemainCapacity))
  return { total, used: Math.max(0, used) }
}

/**
 * 汇总 resource-summary → split 后的窗口（社区 usageOf 的核心口径）。
 * 返回值保持 { plan, windows } 供 auth.usage() 直接使用。
 * @param {any} sum
 */
export function usageFromSummary(sum) {
  const plan = { total: 0, used: 0 }
  const extra = { total: 0, used: 0 }
  let left = 0
  let bags = 0

  const groups = (Array.isArray(sum?.CreditGroups) ? sum.CreditGroups : []).filter(hasTotal)
  if (groups.length) {
    for (const g of groups) {
      const b = bucketOf(g)
      if (g?.Kind === "plan_base") {
        plan.total += b.total
        plan.used += b.used
      } else {
        extra.total += b.total
        extra.used += b.used
      }
    }
  } else {
    const sub = sum?.SubscriptionPackageCode
    const isPlan = (code) => !!code && (code === sub || PLAN_CODES.has(code) || code === FREE_MON)
    for (const p of Array.isArray(sum?.Packages) ? sum.Packages : []) {
      if (!hasTotal(p)) continue
      const b = bucketOf(p)
      if (isPlan(p?.PackageCode)) {
        plan.total += b.total
        plan.used += b.used
      } else {
        extra.total += b.total
        extra.used += b.used
      }
    }
  }

  for (const p of Array.isArray(sum?.Packages) ? sum.Packages : []) {
    if (hasTotal(p)) continue
    if (p?.CycleRemainCapacity != null && p.CycleRemainCapacity !== "") {
      left += num(p.CycleRemainCapacity)
      bags += 1
    }
  }

  const planName = String(sum?.SubscriptionPackageName ?? "").trim() || (sum?.IsPaidUser ? "Pro" : "Free plan")
  /** @type {any} */
  const out = { plan: planName, windows: [] }
  const total = plan.total + extra.total
  const totalUsed = plan.used + extra.used

  const shareWindow = (name, b) => ({
    name,
    used: percent(b.used, b.total),
    display: `${compact(b.used)} / ${compact(b.total)}`,
    unit: "credits",
    aside: true,
  })
  const countWindow = (name, used, limit) => ({
    name,
    used: percent(used, limit),
    display: `${compact(used)} / ${compact(limit)}`,
    amount: used,
    limit,
    unit: "credits",
  })

  if (plan.total > 0 && extra.total > 0) {
    out.windows.push(shareWindow("Credits", plan), shareWindow("Extra credits", extra), countWindow("Total credits", totalUsed, total))
  } else if (total > 0) {
    out.windows.push(countWindow("Credits", totalUsed, total))
  }
  if (bags > 0 && (total === 0 || left > 0)) {
    out.windows.push({ name: "Prepaid credits", balance: left, display: `${compact(left)} credits`, unit: "credits" })
  }
  return out
}

/** 企业（团队）账号：resource-summary 可能没有任何 Packages，走企业 meter（社区 #1904）。 */
export function enterpriseUsage(data) {
  const limit = num(data?.limitNum)
  if (!(limit > 0)) return null
  const used = Math.max(0, num(data?.credit))
  const w = {
    name: "Credits",
    used: percent(used, limit),
    display: `${compact(used)} / ${compact(limit)}`,
    amount: used,
    limit,
    unit: "credits",
  }
  const at = (v) => {
    if (typeof v !== "string") return 0
    const s = v.trim()
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) return 0
    return Date.parse(s.replace(" ", "T") + "+08:00")
  }
  const reset = at(data?.cycleResetTime)
  const start = at(data?.cycleStartTime)
  const ww = { ...w }
  if (reset > 0) ww.resetsAt = new Date(reset).toISOString()
  if (reset > start && start > 0) ww.span = Math.round((reset - start) / 1000)
  return { plan: "Enterprise", windows: [ww] }
}

/** 旧 `/v2` 资源包明细的逐分支解析（billing.go:484-541）；保留为降级路径。 */
export function packageAmounts(pkg) {
  const n = (v) => {
    const x = Number(v ?? 0)
    return Number.isFinite(x) ? x : 0
  }
  let remain = 0
  let used = 0
  let size = n(pkg?.CycleCapacitySize)

  if (size > 0) {
    remain = Math.max(0, Math.min(n(pkg?.CycleCapacityRemain), size))
    used = size - remain
    const explicit = n(pkg?.CycleCapacityUsed)
    if (explicit > used) {
      used = explicit
      if (size >= used) remain = size - used
    }
    return { remain, used, size }
  }

  const cycleRemain = n(pkg?.CycleCapacityRemain)
  const cycleUsed = n(pkg?.CycleCapacityUsed)
  if (cycleRemain > 0 || cycleUsed > 0) {
    remain = Math.max(0, cycleRemain)
    used = Math.max(0, cycleUsed)
    size = remain + used
    const lifetime = n(pkg?.CapacitySize)
    if (lifetime > size) {
      size = lifetime
      if (size >= remain) used = size - remain
    }
    return { remain, used, size }
  }

  remain = Math.max(0, n(pkg?.CapacityRemain))
  used = Math.max(0, n(pkg?.CapacityUsed))
  size = n(pkg?.CapacitySize)
  if (size <= 0) size = remain + used
  if (used === 0 && size > remain) used = size - remain
  return { remain, used, size }
}

/**
 * 汇总旧 `/v2` 响应里的所有包。
 * @param {any} json
 */
export function summarize(json) {
  const accounts = json?.Response?.Data?.Accounts ?? json?.data?.Response?.Data?.Accounts ?? json?.Accounts
  const list = Array.isArray(accounts) ? accounts : []
  let remain = 0
  let used = 0
  let size = 0
  let resetsAt = null
  for (const pkg of list) {
    const a = packageAmounts(pkg)
    remain += a.remain
    used += a.used
    size += a.size
    const end = pkg?.CycleEndTime ?? pkg?.cycleEndTime ?? pkg?.cycle_end_time
    if (end) {
      const at = Date.parse(String(end).replace(" ", "T"))
      if (Number.isFinite(at) && (!resetsAt || at < resetsAt)) resetsAt = at
    }
  }
  if (size > 0) {
    const derived = Math.max(0, size - remain)
    if (derived > used) used = derived
  }
  const dosage = Number(json?.Response?.Data?.TotalDosage ?? json?.data?.Response?.Data?.TotalDosage ?? 0)
  if (Number.isFinite(dosage) && dosage > size) {
    size = dosage
    const derived = Math.max(0, size - remain)
    if (derived > used) used = derived
  }
  return { packages: list.length, remain, used, size, resetsAt }
}

/** 旧 `/v2` 汇总 → 旧卡片窗口（降级路径；保持原有展示）。 */
function legacyUsage(s) {
  if (!(s.size > 0)) {
    return {
      error: `上游没有返回可用的额度容量（资源包 ${s.packages} 个，容量 0）——这个账号可能还没开通计费包，或计费口径变了`,
      windows: [],
    }
  }
  const windows = [
    {
      name: "积分额度",
      amount: s.used,
      limit: s.size,
      unit: "credits",
      display: `剩余 ${Number(s.remain).toLocaleString("en-US")} / 共 ${Number(s.size).toLocaleString("en-US")}`,
      ...(s.resetsAt ? { resetsAt: s.resetsAt } : {}),
    },
  ]
  if (s.packages > 1) {
    windows.push({
      name: "资源包数量",
      textOnly: true,
      display: `共 ${s.packages} 个资源包（体验/签到/赠送分别计量）`,
    })
  }
  return { plan: "CodeBuddy 积分", windows }
}

async function fetchMeter(auth, path, body = {}) {
  const region = regionOf(auth)
  const base = (REALMS[region] ?? REALMS.cn).billing
  const headers = await withTuringDeviceToken(billingHeaders(auth), auth)
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const text = await res.text()
  if (res.status === 401 || res.status === 403) {
    throw Object.assign(new Error(`额度接口拒绝（HTTP ${res.status}）——登录态可能已失效`), { status: res.status })
  }
  if (!res.ok) throw new Error(`额度接口 HTTP ${res.status}：${text.slice(0, 160)}`)
  let json
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error(`额度接口返回的不是 JSON：${text.slice(0, 160)}`)
  }
  const code = Number(json?.code ?? 0)
  if (Number.isFinite(code) && code !== 0) {
    throw new Error(`额度接口业务码 code=${code}：${String(json?.msg ?? json?.message ?? "").slice(0, 160)}`)
  }
  return json?.data ?? json
}

async function fetchResource(auth) {
  const now = new Date()
  const body = {
    PageNumber: 1,
    PageSize: 100,
    ProductCode: "p_tcaca",
    Status: [0, 3],
    PackageEndTimeRangeBegin: fmt(now),
    PackageEndTimeRangeEnd: fmt(new Date(now.getTime() + 36_500 * 24 * 3600_000)),
  }
  return fetchMeter(auth, LEGACY_PATH, body)
}

export function usageHook() {
  return async (getAuth) => {
    const auth = await getAuth()
    const access = String(auth?.access ?? auth?.key ?? "")
    if (!access) return { error: "尚未登录 CodeBuddy", windows: [] }
    const uid = String(auth?.metadata?.uid ?? "anon")
    const cacheKey = `${regionOf(auth)}:${uid}`

    const hit = CACHE.get(cacheKey)
    const now = Date.now()
    /** @type {any} */
    let out
    if (hit && now - hit.at < CACHE_MS) {
      out = hit.value
    } else {
      let firstErr
      // ① 社区口径：resource-summary（推荐；数据最干净，带 Plan/Extra 拆分）
      try {
        const sum = await fetchMeter(auth, SUMMARY_PATH)
        const built = usageFromSummary(sum)
        if (built.windows.length) out = built
      } catch (err) {
        firstErr = err
      }
      // ② 企业账号 summary 无 Packages 时走企业 meter
      if (!out?.windows?.length) {
        try {
          const ent = enterpriseUsage(await fetchMeter(auth, ENTERPRISE_PATH))
          if (ent?.windows?.length) out = ent
        } catch (err) {
          firstErr ??= err
        }
      }
      // ③ 最后的降级：旧 /v2 资源包明细
      if (!out?.windows?.length) {
        try {
          const old = legacyUsage(summarize(await fetchResource(auth)))
          if (old.windows.length) out = old
        } catch (err) {
          firstErr ??= err
        }
      }
      if (!out?.windows?.length) {
        return { error: `读取 CodeBuddy 额度失败：${firstErr?.message ?? "上游没有返回可用额度"}`, windows: [] }
      }
      CACHE.set(cacheKey, { at: now, value: out })
    }

    return buildUsage(out)
  }
}

/** 测试用：清缓存。 */
export function clearUsageCache() {
  CACHE.clear()
}
