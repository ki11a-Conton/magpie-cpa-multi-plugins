// auth.checkin —— ZCode 的免费额度领取（活动 / 周末 / Start Plan）。
//
// magpie 每天（北京时间）自动调一次这个钩子，卡片上的「签到」按钮调同一个。
// 这里做的不是「每日签到送积分」，而是「把当前可领的免费额度包全部领一遍」：
//   · 先扫三条发现通道（marketing/touch、billing/preview、client/configs）
//   · **发现全空是常态**（notes §10.3：活动只挂客户端 banner，三条通道对非客户端全静默）
//     → 改按日期枚举 plan_id 探测（今天/次日/前日 × 带/不带 wk-），每个候选现铸一个码
//   · 刚领到 → claimed + credit；已领过 → done；3012 风控 → failed 且**明确要求停手**
//
// ⚠ 弹窗说明：只有需要验证码的活动才会在本机弹 Edge 窗口铸码（每次约 4 秒），
//   铸造次数有上限（默认 4 次），拿到 param 立刻关窗。

import { claimPlan, discoverPlans, probeClaim } from "./claim.mjs"
import { captchaAvailable } from "./captcha.mjs"
import { checkClaimGuard, claimGapWaitMs, markAttempt, noteClaimOutcome } from "./claim-guard.mjs"

/** 探测上限：默认枚举今天 ±1 天（最多 4 次铸造，≈ 今天两种写法 + 次日/前日）。 */
function envInt(name, fallback) {
  const v = String(process.env[name] ?? "").trim()
  if (!v) return fallback
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback
}
export const CLAIM_PROBE_DAYS = "ZCODE_CLAIM_PROBE_DAYS"
export const CLAIM_MAX_MINTS = "ZCODE_CLAIM_MAX_MINTS"

/** 一个 plan 的 grant 总量（用于 claimed 的 credit 展示）。 */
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

/** 从领取结果里取本次实际到账的 grant（优先用上游返回的 plan.entitlements）。 */
function creditedOf(result, fallbackPlan) {
  const fromUpstream = result?.plan?.entitlements ?? result?.plan?.grants
  if (Array.isArray(fromUpstream) && fromUpstream.length) {
    return fromUpstream.reduce((sum, e) => sum + (Number(e?.grant ?? e?.grant_units ?? 0) || 0), 0)
  }
  return grantTotal(fallbackPlan)
}

/**
 * @param {{ mintCaptcha?: () => Promise<string> }} [opts] 测试注入假铸造器
 */
export function checkinHook(opts = {}) {
  return async (getAuth) => {
    const auth = await getAuth()
    const jwt = String(auth?.metadata?.jwt ?? auth?.refresh ?? "").trim()
    if (!jwt) return { outcome: "failed", message: "尚未登录 ZCode，无法领取免费额度" }

    // 2026-12-16 防风控护栏：3012 后全局/账号 hold 期间不发任何请求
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
      // ⚠ 2026-11-27 最重要的一课：三条发现通道对活动**全部静默**（notes §10.3），
      //   所以 discovery 全空 ≠ 没有活动。改按日期枚举 plan_id 去试（每个候选现铸码）。
      return probeAndReport(auth, opts, errors)
    }

    // 同 IP 串行领取：与源码的 claimAccountGapBase = 45s 一致
    const gap = claimGapWaitMs(auth)
    if (gap > 0) await new Promise((r) => setTimeout(r, gap))
    markAttempt(auth)

    /** @type {string[]} */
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
          // 3012 = 账号风控：立刻停手，后面的 plan 也不要再试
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

    // 只要有一个 plan 领成功，就清掉本轮其它候选留下的 captcha/风控冷却：
    // 多 plan 循环里第一个成功、第二个候选又回 3007 时，不该把已成功的账号
    // 关进 10 分钟冷却（2026-12-18 主账号实测碰到）。
    if (anySuccess) noteClaimOutcome(auth, "ok")

    const message = lines.join("\n") || firstError || "没有可领取的活动"

    // 有 captcha 且本机不能自动过 → 让用户去官方 App（契约里的 captcha 分支）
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

/**
 * discovery 全空时的按日期枚举探测，并把结果映射成 magpie 的 outcome。
 *
 * 关键语义（notes §10.6/§10.7）：
 *   · 3012 = **账号风控**（msg「账号或者网络环境存在异常」），不是客户端证明失败，
 *     也不是登录失效 —— 必须 failed + 明确让用户停手几小时，绝不能连续重试
 *   · 3002 = 频率限制，同样停手等 Retry-After
 *   · 1003 = 已领过 → done
 *   · 1001 = 猜的日期不存在 → 继续猜下一个（probeClaim 内部已处理）
 *
 * @param {any} auth
 * @param {{ mintCaptcha?: any }} opts
 * @param {string[]} discoveryErrors
 */
async function probeAndReport(auth, opts, discoveryErrors) {
  const probeDays = envInt(CLAIM_PROBE_DAYS, 1)
  const maxMints = envInt(CLAIM_MAX_MINTS, 4)

  // 同 IP 串行领取：与源码 claimAccountGapBase 一致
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
