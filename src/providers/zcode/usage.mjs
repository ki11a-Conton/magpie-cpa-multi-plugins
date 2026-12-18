// 额度窗口 —— 账务平面的额度包列表。
//
// 移植自 upstream/cpa-multi-plugins/plugins/zcode/quota.go（fetchQuotaSnapshot /
// summarizeBalances）。
//
// 端点：GET {ZCODE_ORIGIN}/api/v1/zcode-plan/billing/balance?app_version=&platform=
// 头：TV 身份集（**没有** X-ZCode-Agent）+ Authorization: Bearer {plan JWT}
//     + 稳定的 X-Device-Mid（缺这个头活动网关回 biz 3001，quota.go:10-12 实测）
//
// 每一行 balances[] 就是这个账号的一个额度包：
//   { show_name, remaining_units, total_units, used_units, unit_type, expires_at }

import { createHash } from "node:crypto"
import { req } from "../../core/http.mjs"
import { usage } from "../../core/quota.mjs"
import { PATH_BILLING_BALANCE, ZCODE_API, planOf, providerOf } from "./context.mjs"
import { contextIdentityHeaders, identityConfig, platformArch } from "./identity.mjs"

/** 数值兼容 snake_case / camelCase（quota.go zcodeBalance 的双拼写）。 */
function unit(row, snake, camel) {
  const n = Number(row?.[snake] ?? row?.[camel] ?? 0)
  return Number.isFinite(n) ? n : 0
}

/**
 * 稳定的 X-Device-Mid：由 uid 派生，格式是 UUID。
 *
 * 为什么必须稳定而不是每次随机：活动网关把这个头当成设备身份，随机值等于每次
 * 都是一台新机器，活动资格会来回闪烁（quota.go 与 craft 注释都提到这点）。
 * @param {string} uid
 */
export function deviceMidFor(uid) {
  const h = createHash("sha256").update(`zcode-device:${String(uid ?? "anonymous")}`, "utf8").digest("hex")
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`
}

/** 一行余额 → 一条窗口。总量为 0 但有余额 → 钱包型；两者都 0 → 跳过。 */
function balanceWindow(row, index) {
  const total = unit(row, "total_units", "totalUnits")
  const used = unit(row, "used_units", "usedUnits")
  const remaining = unit(row, "remaining_units", "remainingUnits")
  const unitType = String(row?.unit_type ?? row?.unitType ?? "").trim()
  const name = String(row?.show_name ?? "").trim() || `额度包 ${index + 1}`
  const label = unitType ? `${name} (${unitType})` : name

  const expiresAt = Number(row?.expires_at ?? 0)
  const until = Number.isFinite(expiresAt) && expiresAt > 0 ? expiresAt : undefined

  if (total > 0) {
    return { name: label, amount: Math.max(0, Math.min(used, total)), limit: total, ...(until ? { until } : {}) }
  }
  if (remaining > 0) {
    return { name: label, balance: remaining, ...(unitType ? { unit: unitType } : {}), ...(until ? { until } : {}) }
  }
  return undefined
}

/**
 * `auth.usage()` 实现。
 * @param {() => Promise<any>} getAuth
 */
export function usageHook() {
  return async (getAuth) => {
    const auth = await getAuth()
    const jwt = String(auth?.metadata?.jwt ?? "").trim()
    if (!jwt) {
      // 没有 plan JWT = 没走完 CLI 登录，账务平面根本查不了
      return { error: "没有 plan JWT（请用 CLI 登录方式重新登录）", windows: [] }
    }

    const uid = String(auth?.metadata?.uid ?? auth?.uid ?? "")
    const url = `${ZCODE_API}${PATH_BILLING_BALANCE}?${new URLSearchParams({
      app_version: identityConfig().appVersion,
      platform: platformArch(),
    })}`

    /** @type {any} */
    let payload
    try {
      const res = await req(url, {
        headers: {
          authorization: `Bearer ${jwt}`,
          accept: "application/json",
          ...contextIdentityHeaders(identityConfig(), { deviceMid: deviceMidFor(uid) }),
        },
        timeoutMs: 15_000,
      })
      if (!res.ok) return { error: `账务接口返回 HTTP ${res.status}`, windows: [] }
      payload = res.json ?? {}
    } catch (err) {
      return { error: `账务接口不可达：${err?.message ?? err}`, windows: [] }
    }

    if (Number(payload?.code ?? 0) !== 0) {
      return { error: `账务接口业务错误：code=${payload?.code} msg=${payload?.msg ?? ""}`, windows: [] }
    }

    const rows = Array.isArray(payload?.data?.balances) ? payload.data.balances : []
    const windows = rows.map(balanceWindow).filter(Boolean)
    const basePlan = [providerOf(auth), planOf(auth)].filter(Boolean).join(" · ")

    // Start Plan / gift 额度：走 billing/balance 的 data.plans[].entitlements[]。
    // 2026-12-18 21:00 实测领取后：balances 仍是 []，额度在
    //   plans[0].entitlements[0] = { show_name:"GLM-5.4", grant_units:100000000,
    //                                effective_at:1797606000 }
    // 以前只看 balances，所以刚领到的 Start Plan 一直显示「没有额度包」。
    // effective_at 之前：显示为待生效（textOnly），并留一条 balance=0 的可用窗口
    // （core 要求至少一条可路由窗口，否则整张卡会抛错）。
    // effective_at 之后：优先用 balances 里的实际 used/remaining；没有行时按 grant 兜底。
    const plans = Array.isArray(payload?.data?.plans) ? payload.data.plans : []
    const serverNow = Number(payload?.data?.server_time ?? 0) || Math.floor(Date.now() / 1000)
    const planIds = new Set(plans.map((p) => String(p?.plan_id ?? "")))
    const samePlan = (row, plan) =>
      row?.user_plan_id && plan?.user_plan_id
        ? row.user_plan_id === plan.user_plan_id
        : String(row?.plan_id ?? "") === String(plan?.plan_id ?? "")
    let giftName = ""
    let hasGift = false
    const pendingWindows = []
    for (const plan of plans) {
      const status = String(plan?.status ?? "").trim().toLowerCase()
      if (status !== "active" && status !== "pending") continue
      const startsAt = Number(plan?.starts_at ?? 0)
      const endsAt = Number(plan?.ends_at ?? 0)
      if (endsAt > 0 && endsAt <= serverNow) continue
      const ents = Array.isArray(plan?.entitlements) ? plan.entitlements : []
      if (!ents.length) continue
      const name = String(plan?.name ?? "").trim() || "Start Plan"
      if (!giftName) giftName = name
      hasGift = true
      // balances 已经给出这个 plan 的实际用量 → 用 balances 的行，不重复造
      if (rows.some((r) => samePlan(r, plan))) continue
      for (const ent of ents) {
        const show = String(ent?.show_name ?? "").trim() || "额度"
        const grant = Number(ent?.grant_units ?? ent?.grantUnits ?? ent?.grant ?? 0) || 0
        const unitType = String(ent?.unit_type ?? ent?.unitType ?? "token")
        const eff = Number(ent?.effective_at ?? ent?.effectiveAt ?? 0) || startsAt
        const notStarted = startsAt > 0 && startsAt > serverNow
        const pending = notStarted || (eff > 0 && eff > serverNow)
        if (pending) {
          const when = new Date((eff || startsAt) * 1000).toLocaleString("zh-CN", {
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
            timeZone: "Asia/Shanghai",
          })
          pendingWindows.push({
            name: `${show} · ${name}（待生效）`,
            textOnly: true,
            aside: true,
            display: `+${grant.toLocaleString()} ${unitType} · ${when} 生效`,
          })
        } else if (grant > 0) {
          windows.push({
            name: `${show} · ${name}`,
            amount: 0,
            limit: grant,
            ...(endsAt > 0 ? { until: endsAt } : {}),
          })
        }
      }
    }
    if (pendingWindows.length) {
      const routable = windows.some((w) => w.aside !== true && (w.used !== undefined || w.balance !== undefined || w.amount !== undefined))
      if (!routable) windows.push({ name: `${giftName || "Start Plan"} 可用额度`, balance: 0, unit: "token" })
      windows.push(...pendingWindows)
    }

    // 老形状兜底：data.entitlements（没有 plans 字段时）
    if (windows.length === 0) {
      const ents = Array.isArray(payload?.data?.entitlements) ? payload.data.entitlements : []
      if (ents.length) {
        const grantSum = ents.reduce((sum, e) => sum + (Number(e?.grant_units ?? e?.grantUnits ?? e?.grant ?? 0) || 0), 0)
        const effAt = Number(ents[0]?.effective_at ?? ents[0]?.effectiveAt ?? 0)
        const effText = effAt > 0 ? `（${new Date(effAt * 1000).toLocaleString("zh-CN", { hour12: false })} 生效）` : "（待生效）"
        windows.push(
          { name: "可用额度", balance: 0 },
          { name: "待生效额度", textOnly: true, display: `+${grantSum.toLocaleString()} ${effText}` },
        )
      }
    }

    if (windows.length === 0) return { error: "上游没有返回任何额度包", windows: [] }

    // 套餐名：额度全部来自 gift plan（没有别的 balances 行）→ 显示 gift 的名字；
    // 否则保留 coding-plan 标签（Start Plan 的待生效窗口名里已标明 plan）。
    const nonGiftBalance = rows.some((r) => !planIds.has(String(r?.plan_id ?? "")))
    const plan = hasGift && !nonGiftBalance ? giftName : basePlan
    return usage({ ...(plan ? { plan } : {}), windows })
  }
}

export const _internals = { balanceWindow, unit }