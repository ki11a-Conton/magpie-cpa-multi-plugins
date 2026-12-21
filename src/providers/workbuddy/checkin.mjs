// auth.checkin —— CodeBuddy / WorkBuddy 的每日签到。
//
// 端点（billing.go fetchCheckinStatus / performCheckinCall）：
//   查状态  POST {base}/v2/billing/meter/checkin-activity-status（主）
//                {base}/v2/billing/meter/checkin-status（备）——两个视图 OR 合并
//   签到    POST {base}/v2/billing/meter/daily-checkin
//
// 语义（checkin.go checkinOneAccount）：
//   · 国际版（global）不支持签到 → ineligible（用「专家加油包」那条路，不在这里做）
//   · 活动未开启（!Active）→ inactive（该账号暂无签到计划）
//   · 今天已签（TodayCheckedIn）→ done
//   · 刚签成功 → claimed + credit（TodayCredit / DailyCredit）+ streak（StreakDays）
//   · 业务软失败（"already checked in"/"已签"/"今日"）→ done，不是失败
//
// magpie 每天（北京时间）自动调一次，卡片上的「签到」按钮调同一个。

import { baseFor, normalizeRegion, regionOf } from "./context.mjs"
import { billingHeaders } from "./headers.mjs"
import { withTuringDeviceToken } from "./turing.mjs"
import { req } from "../../core/http.mjs"
import { parseJson } from "./util.mjs"

/** 读一个状态端点；返回 { sum, hasTodayKey } 或 undefined（失败）。 */
async function readStatusOnce(auth, path) {
  const base = baseFor(regionOf(auth))
  const headers = await withTuringDeviceToken(billingHeaders(auth), auth)
  const res = await req(`${base}${path}`, {
    method: "POST",
    headers,
    body: "{}",
    timeoutMs: 15_000,
  })
  if (!res.ok) return undefined
  const json = res.json ?? parseJson(res.text)
  if (!json || typeof json !== "object") return undefined
  const data = json.data ?? json
  const sum = {
    active: Boolean(data.active ?? data.Active),
    todayCheckedIn: Boolean(data.today_checked_in ?? data.todayCheckedIn),
    streakDays: Number(data.streak_days ?? data.streakDays ?? 0),
    dailyCredit: Number(data.daily_credit ?? data.dailyCredit ?? 0),
    todayCredit: Number(data.today_credit ?? data.todayCredit ?? 0),
    totalCredits: Number(data.total_credits ?? data.totalCredits ?? 0),
    activityName: String(data.activity_name ?? data.activityName ?? ""),
  }
  // 签到日历里有今天 → 也算已签（字段缺失时的交叉证据，billing.go:389-395）
  const dates = data.checkin_dates ?? data.checkinDates
  if (Array.isArray(dates)) {
    const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" })
    if (dates.some((d) => String(d).startsWith(today))) sum.todayCheckedIn = true
  }
  const hasTodayKey = "today_checked_in" in data || "todayCheckedIn" in data
  return { sum, hasTodayKey }
}

/** 两个状态端点 OR 合并（billing.go fetchCheckinStatus）。 */
async function fetchCheckinStatus(auth) {
  let best
  let lastErr
  for (const path of ["/v2/billing/meter/checkin-activity-status", "/v2/billing/meter/checkin-status"]) {
    let got
    try {
      got = await readStatusOnce(auth, path)
    } catch (err) {
      lastErr = err
      continue
    }
    if (!got) continue
    if (!best) best = got.sum
    else {
      // OR 合并布尔值，标量只补缺（billing.go mergeOR）
      best = {
        active: best.active || got.sum.active,
        todayCheckedIn: best.todayCheckedIn || got.sum.todayCheckedIn,
        streakDays: best.streakDays || got.sum.streakDays,
        dailyCredit: best.dailyCredit || got.sum.dailyCredit,
        todayCredit: best.todayCredit || got.sum.todayCredit,
        totalCredits: best.totalCredits || got.sum.totalCredits,
        activityName: best.activityName || got.sum.activityName,
      }
    }
    if (got.hasTodayKey || got.sum.todayCheckedIn) return best
  }
  if (best) return best
  if (lastErr) throw lastErr
  return undefined
}

/** 发起一次签到（performCheckinCall）。 */
async function performCheckinCall(auth) {
  const base = baseFor(regionOf(auth))
  const headers = await withTuringDeviceToken(billingHeaders(auth), auth)
  const res = await req(`${base}/v2/billing/meter/daily-checkin`, {
    method: "POST",
    headers,
    body: "{}",
    timeoutMs: 20_000,
  })
  const json = res.json ?? parseJson(res.text)
  return { httpStatus: res.status, ok: res.ok, json, text: res.text }
}

export function checkinHook() {
  return async (getAuth) => {
    const auth = await getAuth()
    const access = String(auth?.access ?? auth?.key ?? "").trim()
    if (!access) return { outcome: "failed", message: "尚未登录，无法签到" }

    const region = normalizeRegion(regionOf(auth))
    // 国际版（global）不支持签到：那条路是「专家加油包」，不在每日签到里做。
    if (region === "global") {
      return { outcome: "ineligible", message: "国际版（workbuddy.ai）账号不支持每日签到，请使用领取专家加油包" }
    }

    let status
    try {
      status = await fetchCheckinStatus(auth)
    } catch {
      // 状态查询失败不致命：签到接口幂等，业务文案会告诉我们「已签」（checkin.go:326）。
      status = undefined
    }

    if (status?.todayCheckedIn) {
      return {
        outcome: "done",
        streak: status.streakDays || undefined,
        credit: status.todayCredit || status.dailyCredit || undefined,
        message: `今天已签到${status.activityName ? `（${status.activityName}）` : ""}${status.streakDays ? `，连续 ${status.streakDays} 天` : ""}`,
      }
    }
    if (status && !status.active) {
      return { outcome: "inactive", message: "该账号暂无签到计划（签到活动未开启或不适用）" }
    }

    let result
    try {
      result = await performCheckinCall(auth)
    } catch (err) {
      return { outcome: "failed", message: `签到请求失败：${String(err?.message ?? err)}` }
    }

    const { httpStatus, json, text } = result
    const code = Number(json?.code ?? json?.data?.code ?? 0)
    const msg = String(json?.msg ?? json?.message ?? json?.data?.msg ?? "").trim()
    const data = json?.data ?? json ?? {}

    if (httpStatus === 401 || httpStatus === 403) {
      return { outcome: "failed", message: `签到被拒（HTTP ${httpStatus}）：${msg || "登录态可能已失效，请重新登录"}` }
    }
    if (httpStatus >= 500) {
      return { outcome: "failed", message: `签到接口上游故障（HTTP ${httpStatus}），稍后再试` }
    }

    // 业务软失败（"already checked in"/"已签"/"今日"）→ done（checkin.go:360-363）
    const soft = `${msg} ${String(text ?? "")}`.toLowerCase()
    if (code !== 0 && (soft.includes("already") || soft.includes("已签") || soft.includes("今日"))) {
      return { outcome: "done", message: msg || "今天已经签到过了" }
    }

    if (code === 0 || result.ok) {
      const credit = Number(data.today_credit ?? data.todayCredit ?? data.credit ?? data.credits ?? status?.todayCredit ?? status?.dailyCredit ?? 0)
      const streak = Number(data.streak_days ?? data.streakDays ?? status?.streakDays ?? 0)
      return {
        outcome: "claimed",
        credit: credit || undefined,
        streak: streak || undefined,
        message: `签到成功${credit ? `，+${credit} 积分` : ""}${streak ? `，连续 ${streak} 天` : ""}`,
      }
    }

    return { outcome: "failed", message: `签到失败：${msg || `code=${code}` || "未知错误"}` }
  }
}
