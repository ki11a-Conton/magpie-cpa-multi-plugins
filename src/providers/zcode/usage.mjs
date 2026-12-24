import { createHash } from "node:crypto"
import { req } from "../../core/http.mjs"
import { usage } from "../../core/quota.mjs"
import { PATH_BILLING_BALANCE, ZCODE_API, planOf, providerOf } from "./context.mjs"
import { contextIdentityHeaders, identityConfig, platformArch } from "./identity.mjs"

function unit(row, snake, camel) {
  const n = Number(row?.[snake] ?? row?.[camel] ?? 0)
  return Number.isFinite(n) ? n : 0
}

export function deviceMidFor(uid) {
  const h = createHash("sha256").update(`zcode-device:${String(uid ?? "anonymous")}`, "utf8").digest("hex")
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`
}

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

export function usageHook() {
  return async (getAuth) => {
    const auth = await getAuth()
    const jwt = String(auth?.metadata?.jwt ?? "").trim()
    if (!jwt) {

      return { error: "没有 plan JWT（请用 CLI 登录方式重新登录）", windows: [] }
    }

    const uid = String(auth?.metadata?.uid ?? auth?.uid ?? "")
    const url = `${ZCODE_API}${PATH_BILLING_BALANCE}?${new URLSearchParams({
      app_version: identityConfig().appVersion,
      platform: platformArch(),
    })}`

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

    const nonGiftBalance = rows.some((r) => !planIds.has(String(r?.plan_id ?? "")))
    const plan = hasGift && !nonGiftBalance ? giftName : basePlan
    return usage({ ...(plan ? { plan } : {}), windows })
  }
}

export const _internals = { balanceWindow, unit }