import { claimPlan, discoverPlans, probeClaim } from "./claim.mjs"
import { captchaAvailable } from "./captcha.mjs"
import { checkClaimGuard, claimGapWaitMs, markAttempt, noteClaimOutcome } from "./claim-guard.mjs"

function envInt(name, fallback) {
  const v = String(process.env[name] ?? "").trim()
  if (!v) return fallback
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback
}
export const CLAIM_PROBE_DAYS = "ZCODE_CLAIM_PROBE_DAYS"
export const CLAIM_MAX_MINTS = "ZCODE_CLAIM_MAX_MINTS"

function grantTotal(plan) {
  const ents = plan?.grants ?? plan?.entitlements ?? []
  if (Array.isArray(ents) && ents.length) {
    return ents.reduce((sum, e) => sum + (Number(e?.grant ?? e?.grant_units ?? 0) || 0), 0)
  }
  const fromPlan = plan?.plan?.entitlements
  if (Array.isArray(fromPlan)) {
    return fromPlan.reduce((sum, e) => sum + (Number(e?.grant ?? e?.grant_units ?? 0) || 0), 0)
  }
  return 0
}

function creditedOf(result, fallbackPlan) {
  const fromUpstream = result?.plan?.entitlements ?? result?.plan?.grants
  if (Array.isArray(fromUpstream) && fromUpstream.length) {
    return fromUpstream.reduce((sum, e) => sum + (Number(e?.grant ?? e?.grant_units ?? 0) || 0), 0)
  }
  return grantTotal(fallbackPlan)
}

export function checkinHook(opts = {}) {
  return async (getAuth) => {
    const auth = await getAuth()
    const jwt = String(auth?.metadata?.jwt ?? auth?.refresh ?? "").trim()
    if (!jwt) return { outcome: "failed", message: "尚未登录 ZCode，无法领取免费额度" }

    const guard = checkClaimGuard(auth)
    if (guard.blocked) {
      const until = new Date(guard.until).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })
      return {
        outcome: "failed",
        message: `⛔ 账号风控冷却中（${guard.reason}）：到 ${until} 前不再尝试，换个时间/网络再试。`,
      }
    }

    let discovery
    try {
      discovery = await discoverPlans(auth)
    } catch (err) {
      return { outcome: "failed", message: `活动发现失败：${String(err?.message ?? err)}` }
    }

    const { plans, errors } = discovery
    if (!plans.length) {

      return probeAndReport(auth, opts, errors)
    }

    const gap = claimGapWaitMs(auth)
    if (gap > 0) await new Promise((r) => setTimeout(r, gap))
    markAttempt(auth)

    const lines = []
    let credit = 0
    let claimedCount = 0
    let captchaBlocked = false
    let anySuccess = false
    let anyAlready = false
    let firstError = ""

    for (const plan of plans) {
      let result
      try {
        result = await claimPlan(auth, plan.planId, { mintCaptcha: opts.mintCaptcha })
      } catch (err) {
        firstError ||= `${plan.planId}: ${String(err?.message ?? err)}`
        continue
      }
      noteClaimOutcome(auth, result.kind)

      switch (result.kind) {
        case "ok": {
          anySuccess = true
          claimedCount += 1
          const got = creditedOf(result, plan)
          credit += got
          lines.push(`✓ ${plan.name || plan.planId} 领取成功${got ? `（+${got.toLocaleString()}）` : ""}`)
          break
        }
        case "already_claimed":
          anyAlready = true
          lines.push(`· ${plan.name || plan.planId} 今天已领过`)
          break
        case "captcha":
          captchaBlocked = true
          lines.push(`✗ ${plan.name || plan.planId} 需要验证码：${result.message}`)
          break
        case "not_found":
        case "unavailable":
          lines.push(`· ${plan.name || plan.planId} 活动不存在或已结束`)
          break
        case "quota_exhausted":
          lines.push(`· ${plan.name || plan.planId} 今日领取额度已用完`)
          break
        case "ineligible":
          lines.push(`· ${plan.name || plan.planId} 这个账号不符合领取条件`)
          break
        case "login_required":
          firstError ||= `${plan.planId}: 登录态失效，请重新登录`
          break
        case "risk_control":

          return {
            outcome: "failed",
            credit,
            message:
              `⛔ 账号风控（3012）：${result.message || "账号或者网络环境存在异常"}\n` +
              `**请停手**，不要连续重试——每试一次都会把冷却期拉长。隔几小时或明天再试。`,
          }
        case "rate_limited":
          return {
            outcome: "failed",
            credit,
            message: `请求过于频繁（3002）：请等至少 30 分钟后再试，之后每次等待时间会翻倍。`,
          }
        default:
          firstError ||= `${plan.planId}: ${result.message || result.kind}`
      }
    }

    if (anySuccess) noteClaimOutcome(auth, "ok")

    const message = lines.join("\n") || firstError || "没有可领取的活动"

    if (captchaBlocked && !captchaAvailable() && !anySuccess) {
      return {
        outcome: "captcha",
        credit,
        message: `${message}\n（本机没有 Edge，无法自动过验证码；请去 ZCode 官方客户端手动领取）`,
      }
    }
    if (anySuccess) {
      return {
        outcome: "claimed",
        credit,
        message: `本次领取 ${claimedCount} 个额度包，共 +${credit.toLocaleString()} tokens\n${message}`,
      }
    }

    if (captchaBlocked) {
      return { outcome: "captcha", credit, message: `${message}\n（验证码活动：已尝试自动铸造，未成功；可去官方客户端手动领取）` }
    }

    if (anyAlready) {
      return { outcome: "done", credit, message: message || "今天已经领过了" }
    }

    if (firstError) {
      return { outcome: "failed", credit, message: `${message}\n${firstError}` }
    }

    return { outcome: "inactive", credit, message: message || "当前没有可领取的活动" }
  }
}

async function probeAndReport(auth, opts, discoveryErrors) {
  const probeDays = envInt(CLAIM_PROBE_DAYS, 1)
  const maxMints = envInt(CLAIM_MAX_MINTS, 4)

  const gap = claimGapWaitMs(auth)
  if (gap > 0) await new Promise((r) => setTimeout(r, gap))
  markAttempt(auth)

  let probe
  try {
    probe = await probeClaim(auth, { mintCaptcha: opts.mintCaptcha, probeDays, maxMints })
  } catch (err) {
    return { outcome: "failed", message: `日期枚举探测失败：${String(err?.message ?? err)}` }
  }
  noteClaimOutcome(auth, probe.kind)

  const triedNote = probe.tried?.length ? `（试过 ${probe.tried.map((t) => t.planId).join("、")}）` : ""
  const discNote = discoveryErrors?.length ? `\n发现通道：${discoveryErrors[0]}` : ""

  switch (probe.kind) {
    case "ok": {
      const credit = Number(probe.plan?.entitlements?.reduce?.((s, e) => s + (Number(e?.grant ?? e?.grant_units ?? 0) || 0), 0) ?? 0)
      return {
        outcome: "claimed",
        credit: credit || undefined,
        message: `✓ 领取成功：${probe.planId}${credit ? `（+${credit.toLocaleString()} tokens）` : ""}\n额度通常当天 23:00 生效${discNote}`,
      }
    }
    case "already_claimed":
      return {
        outcome: "done",
        message: `今天已经领过了${probe.planId ? `（${probe.planId}）` : ""}${triedNote}${discNote}`,
      }
    case "risk_control":
      return {
        outcome: "failed",
        message:
          `⛔ 账号风控（3012）：${probe.message || "账号或者网络环境存在异常"}\n` +
          `**请停手**，不要连续重试——每试一次都会把冷却期拉长。隔几小时或明天再试。${triedNote}`,
      }
    case "rate_limited":
      return {
        outcome: "failed",
        message: `请求过于频繁（3002）：请等至少 30 分钟后再试，之后每次等待时间会翻倍。${triedNote}`,
      }
    case "login_required":
      return { outcome: "failed", message: "登录态失效，请重新登录 ZCode 后再试" }
    case "captcha":
      return {
        outcome: "captcha",
        message: captchaAvailable()
          ? `验证码铸造未成功：${probe.message}\n可去 ZCode 官方客户端手动领取。`
          : `需要验证码，但本机没有 Edge 无法自动过码；请去 ZCode 官方客户端手动领取。`,
      }
    case "quota_exhausted":
      return { outcome: "done", message: `本期名额/额度已耗尽（1005），等下一期。${triedNote}` }
    case "ineligible":
      return {
        outcome: "inactive",
        message: `当期不对该账号开放（1004）：多半是 identity_version 旧了。${triedNote}`,
      }
    case "not_found":
    case "unavailable":
    default:
      return {
        outcome: "inactive",
        message: `没有找到可领的活动：按日期枚举了今天±${probeDays}天的两种写法（带/不带 wk-），共铸码 ${probe.mints} 次${triedNote}${discNote}`,
      }
  }
}
