// ZCode 免费额度领取：活动发现（三通道）+ **按日期枚举探测** + 领取 + 3007 验证码。
//
// 机制（dj 的 zcode-claim-notes.md §10 + Go 源 claim.go/preview.go）：
//   · 领取 POST /api/v1/zcode-plan/billing/claim，**最小头集**（Authorization、
//     Content-Type、两个 X-Aliyun-Captcha-*、X-ZCode-App-Version、X-Platform）。
//     官方发 claim **不带 X-Device-Mid**（app.asar claimManualPlan 实证），这里也不带。
//   · **3007 验证码在 plan 校验之前**：不带 param 时任何 plan_id（连不存在的）都回 3007，
//     必须铸一个阿里云 verify param 才知道真实业务码。
//
// ⚠ 2026-11-27 最重要的一课（notes §10.2/§10.3）：**三条发现通道对活动全部静默**
//   （marketing/touch、billing/preview、client/configs 在 3.17.2 / 3.18.2 / 3.19.1 / 4.0.0
//   四个版本下都返回空）。活动只挂在客户端横幅上，对"非客户端"的发现接口不暴露。
//   所以 **discovery 全空 ≠ 没有活动**，必须按日期**枚举 plan_id** 去试：
//     zcode-v3-start-plan-MMdd
//     zcode-v3-start-plan-wk-MMdd      ← wk- 前缀时有时无，必须两种都试
//   三期实证：1119 期不带 wk-，1120 期带 wk-，1127 期不带。
//
// 发现端点（Base = https://zcode.z.ai/api/v1）：
//   ① GET /marketing/touch?seq=0..N      banner 按钮 claim_zcode_plan → args.plan_id
//   ② GET /zcode-plan/billing/preview    常规活动（官方只发 Authorization，版本走 query）
//   ③ GET /client/configs                startPlanPreview.planId（基础 Start Plan）+ captcha 配置

import { ZCODE_API, ZCODE_APP_VERSION } from "./context.mjs"
import { contextIdentityHeaders, identityConfig } from "./identity.mjs"
import { deviceMidFor } from "./usage.mjs"
import { mintCaptchaParam } from "./captcha.mjs"
import { req } from "../../core/http.mjs"

/** 官方客户端的平台串（X-Platform；Go 用 YB()）。 */
function platformArg() {
  return process.platform === "win32" ? "windows-x64" : `${process.platform}-${process.arch}`
}

/** 内置的验证码兜底配置（与 dj 的 mint-captcha.js 常量一致）。 */
const CAPTCHA_FALLBACK = Object.freeze({ sceneId: "11xygtvd", prefix: "no8xfe", region: "cn" })

/** 账号的账务 JWT（claim/preview 的 Authorization；Go 用 sa.Auth.JWT）。 */
function jwtOf(auth) {
  return String(auth?.metadata?.jwt ?? auth?.refresh ?? "").trim()
}

function uidOf(auth) {
  return String(auth?.metadata?.uid ?? auth?.uid ?? "")
}

/** 账务/发现平面的头（TV identity + X-Device-Mid + Bearer JWT）。 */
function discoveryHeaders(auth) {
  const uid = uidOf(auth)
  return {
    ...contextIdentityHeaders(identityConfig(), { deviceMid: deviceMidFor(uid) }),
    authorization: `Bearer ${jwtOf(auth)}`,
    accept: "application/json",
  }
}

/** 领取平面的**最小**头集（claim.go / app.asar claimManualPlan：不发 TV identity、
 *  也不发 X-Device-Mid —— 官方实证只有 Authorization + Content-Type + 两个验证码头
 *  + X-ZCode-App-Version + X-Platform）。 */
function claimHeaders(auth, { captchaParam, region } = {}) {
  /** @type {Record<string,string>} */
  const h = {
    authorization: `Bearer ${jwtOf(auth)}`,
    "content-type": "application/json",
    "X-ZCode-App-Version": ZCODE_APP_VERSION,
    "X-Platform": platformArg(),
  }
  // 2026-12-18 实测（21:00 活动开放后）：不带 X-Device-Mid 时领取接口回
  // 3001「Invalid request parameters.」；带上从 uid 派生的稳定 X-Device-Mid
  // 立即 HTTP 200 code=0 领取成功。源 claim.go 也是「有 DeviceMid 就带」
  // （campaign-gated deviation 0828 + 0918）。之前「官方 claim 不带」的结论已过时。
  const mid = deviceMidFor(uidOf(auth))
  if (mid) h["X-Device-Mid"] = mid
  if (captchaParam) {
    h["X-Aliyun-Captcha-Verify-Param"] = captchaParam
    h["X-Aliyun-Captcha-Verify-Region"] = region ?? CAPTCHA_FALLBACK.region
  }
  return h
}

// ── 活动发现 ─────────────────────────────────────────────────────────────────

/** 递归扫 JSON 树，找 claim_zcode_plan 的 plan_id（营销位 banner 按钮）。 */
function findClaimPlanIds(node, out = new Set()) {
  if (!node || typeof node !== "object") return out
  if (Array.isArray(node)) {
    for (const item of node) findClaimPlanIds(item, out)
    return out
  }
  const type = String(node.type ?? node.action?.type ?? "").toLowerCase()
  const args = node.args ?? node.action?.args ?? node
  if (type === "claim_zcode_plan" || node.action?.type === "claim_zcode_plan") {
    const pid = String(args?.plan_id ?? args?.planId ?? args?.planID ?? "").trim()
    if (pid) out.add(pid)
  }
  // startPlanPreview.planId（基础 Start Plan）
  if (node.startPlanPreview && typeof node.startPlanPreview === "object") {
    const pid = String(node.startPlanPreview.planId ?? node.startPlanPreview.plan_id ?? "").trim()
    if (pid) out.add(pid)
  }
  for (const v of Object.values(node)) {
    if (v && typeof v === "object") findClaimPlanIds(v, out)
  }
  return out
}

/** 从 preview 响应里挑可领的 plan（含 entitlements 的 grant 信息）。 */
function findPreviewPlans(json) {
  /** @type {Map<string, {planId:string,name:string,grants:any[],source:string}>} */
  const found = new Map()
  const seen = new WeakSet()
  function walk(node) {
    if (!node || typeof node !== "object" || seen.has(node)) return
    seen.add(node)
    if (Array.isArray(node)) {
      for (const item of node) walk(item)
      return
    }
    const pid = String(node.plan_id ?? node.planId ?? "").trim()
    const ents = node.entitlements ?? node.entitlement ?? node.grants
    if (pid && Array.isArray(ents) && ents.length) {
      const grants = ents.map((e) => ({
        name: String(e?.name ?? e?.show_name ?? ""),
        grant: Number(e?.grant ?? e?.grant_units ?? 0),
        unit: String(e?.unit ?? ""),
        effectiveAt: Number(e?.effective_at ?? e?.effectiveAt ?? 0),
      }))
      found.set(pid, { planId: pid, name: String(node.name ?? node.show_name ?? pid), grants, source: "billing/preview" })
    }
    for (const v of Object.values(node)) if (v && typeof v === "object") walk(v)
  }
  walk(json)
  return [...found.values()]
}

/**
 * 扫三条通道，返回这个账号当前可领的活动。
 * @param {any} auth
 * @returns {Promise<{ plans: Array<{planId:string,name:string,grants:any[],source:string}>, errors: string[] }>}
 */
export async function discoverPlans(auth) {
  const headers = discoveryHeaders(auth)
  /** @type {Map<string, any>} */
  const byId = new Map()
  const errors = []

  // ① 营销位 marketing/touch（活动真正的入口）
  for (let seq = 0; seq <= 3; seq++) {
    try {
      const res = await req(`${ZCODE_API}/marketing/touch?seq=${seq}`, { headers, timeoutMs: 15_000 })
      if (!res.ok) {
        if (seq === 0) errors.push(`marketing/touch HTTP ${res.status}`)
        break
      }
      const ids = findClaimPlanIds(res.json)
      for (const pid of ids) {
        if (!byId.has(pid)) byId.set(pid, { planId: pid, name: pid, grants: [], source: "marketing/touch" })
      }
      if (ids.size === 0 && seq > 0) break // 没有更多活动就停
    } catch (err) {
      errors.push(`marketing/touch seq=${seq}: ${String(err?.message ?? err)}`)
      break
    }
  }

  // ② billing/preview（常规活动 + grant 明细）
  // 官方 preview 只要 Authorization，版本/平台走 query（notes §10.5 实证）
  try {
    const res = await req(
      `${ZCODE_API}/zcode-plan/billing/preview?app_version=${encodeURIComponent(ZCODE_APP_VERSION)}&platform=${encodeURIComponent(platformArg())}`,
      { headers: { authorization: `Bearer ${jwtOf(auth)}`, accept: "application/json" }, timeoutMs: 15_000 },
    )
    if (res.ok) {
      for (const plan of findPreviewPlans(res.json)) {
        byId.set(plan.planId, { ...byId.get(plan.planId), ...plan })
      }
    } else if (res.status !== 404) {
      errors.push(`billing/preview HTTP ${res.status}`)
    }
  } catch (err) {
    errors.push(`billing/preview: ${String(err?.message ?? err)}`)
  }

  // ③ client/configs（基础 Start Plan + 验证码配置）
  try {
    const res = await req(`${ZCODE_API}/client/configs`, { headers, timeoutMs: 15_000 })
    if (res.ok) {
      const ids = findClaimPlanIds(res.json)
      for (const pid of ids) {
        if (!byId.has(pid)) byId.set(pid, { planId: pid, name: pid, grants: [], source: "client/configs" })
      }
    }
  } catch (err) {
    errors.push(`client/configs: ${String(err?.message ?? err)}`)
  }

  return { plans: [...byId.values()], errors }
}

/**
 * 从 `GET /client/configs` 的 `configs.captcha` 读验证码配置（region/prefix/sceneId）。
 * 官方 `readValidatedRequestVerificationConfig` 要求三者都是非空字符串，否则抛错；
 * 这里读不到就退回内置常量（与 dj 脚本一致），并在返回值里标明来源。
 *
 * @param {any} auth
 * @returns {Promise<{ sceneId: string, prefix: string, region: string, source: "configs" | "fallback" }>}
 */
export async function readCaptchaConfig(auth) {
  try {
    const res = await req(`${ZCODE_API}/client/configs`, { headers: discoveryHeaders(auth), timeoutMs: 15_000 })
    if (res.ok) {
      const cap = res.json?.configs?.captcha ?? res.json?.captcha ?? res.json?.data?.configs?.captcha
      const sceneId = String(cap?.sceneId ?? cap?.scene_id ?? "").trim()
      const prefix = String(cap?.prefix ?? "").trim()
      const region = String(cap?.region ?? "").trim()
      // 三者都非空才算有效（官方的校验条件）
      if (sceneId && prefix && region) return { sceneId, prefix, region, source: "configs" }
    }
  } catch {
    /* 读不到就用兜底 */
  }
  return { ...CAPTCHA_FALLBACK, source: "fallback" }
}

// ── 领取 ─────────────────────────────────────────────────────────────────────

/** 业务码 → 类别（Go classifyClaimCode / desktop classifyClaimCode + notes §10.7 全表）。 */
export function classifyClaimCode(code) {
  const n = Number(code)
  switch (n) {
    case 0:
      return "ok"
    case 1001:
      return "not_found"
    case 1002:
      return "unavailable"
    case 1003:
      return "already_claimed"
    case 1004:
      return "ineligible"
    case 1005:
      return "quota_exhausted"
    case 3001:
      return "invalid_request"
    // 3002 请求过于频繁：不是账号风控，但也要停手等 Retry-After
    case 3002:
      return "rate_limited"
    case 3007:
      return "captcha"
    // 3012 在**领取接口**是「账号或者网络环境存在异常」= 账号风控
    // （与聊天接口的 3012「客户端证明失败」完全不同的语义，别混）
    case 3012:
      return "risk_control"
    case 401:
      return "login_required"
    default:
      return "unknown"
  }
}

/** 这些结果出现后就不要再猜下一个 plan_id 了。 */
const STOP_KINDS = new Set(["ok", "already_claimed", "risk_control", "rate_limited", "login_required"])

/** 从领取响应里取业务码（数字/字符串/嵌套都忍）。 */
function bizCodeOf(json, text) {
  const direct = Number(json?.code)
  if (Number.isFinite(direct)) return direct
  const nested = Number(json?.data?.code)
  if (Number.isFinite(nested)) return nested
  const m = String(text ?? "").match(/"code"\s*:\s*"?(-?\d+)"?/)
  return m ? Number(m[1]) : 0
}

/**
 * 对一个 plan_id 发起一次领取（不带验证码）。
 * @returns {Promise<{ kind: string, code: number, message: string, plan: any }>}
 */
export async function claimOnce(auth, planId, { captchaParam, region } = {}) {
  const res = await req(`${ZCODE_API}/zcode-plan/billing/claim`, {
    method: "POST",
    headers: claimHeaders(auth, { captchaParam, region }),
    body: JSON.stringify({ plan_id: planId }),
    timeoutMs: 20_000,
  })
  const json = res.json
  const code = bizCodeOf(json, res.text)
  const kind = res.status === 401 ? "login_required" : classifyClaimCode(code)
  const message = String(json?.msg ?? json?.message ?? (kind === "ok" ? "Plan claimed successfully" : res.text ?? "")).slice(0, 300)
  return { kind, code, message, plan: json?.data?.plan ?? json?.data ?? undefined, httpStatus: res.status }
}

/**
 * 领取一个 plan，命中 3007 时自动铸一个阿里云 param 重试一次。
 *
 * @param {any} auth
 * @param {string} planId
 * @param {{ mintCaptcha?: () => Promise<string>, region?: string }} [opts]
 *   `mintCaptcha` 默认是本机 Edge 的 CDP 铸造（可见窗口）；测试注入假铸造器。
 * @returns {Promise<{ kind: string, code: number, message: string, plan: any, captchaUsed: boolean }>}
 */
export async function claimPlan(auth, planId, opts = {}) {
  const region = opts.region ?? "cn"
  const first = await claimOnce(auth, planId, { region })
  if (first.kind !== "captcha") return { ...first, captchaUsed: false }

  // 3007：铸一个 param 重试一次（只重试一次，param 是一次性的）
  // 2026-12-18：默认铸造要带 `client/configs` 的动态 sceneId/prefix/region，
  // 并对「Edge 加载阿里云 SDK 失败」这类瞬时网络错重试（见 mintWithRetry）。
  // 注入了 mintCaptcha（测试/自定义）时不额外读 config，避免多打一次网络。
  let cfg = opts.captchaConfig
  const mint =
    opts.mintCaptcha ??
    (async () => {
      cfg ??= await readCaptchaConfig(auth).catch(() => CAPTCHA_FALLBACK)
      return mintCaptchaParam({ timeoutMs: 90_000, sceneId: cfg?.sceneId, prefix: cfg?.prefix, region: cfg?.region })
    })
  // 2026-12-18 21:10 多账号连领实测：偶尔铸出来的 param 会被上游回
  // 3007「Captcha verification failed」——再铸一个新码就能过。
  // 参数是一次性的，所以这里最多重铸 3 次（每次都新开 Edge 窗口）。
  const MAX_ROUNDS = 3
  let last = first
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    let param
    try {
      param = await mintWithRetry(mint, opts.mintCaptcha ? 1 : 2)
    } catch (err) {
      return {
        ...last,
        kind: "captcha",
        message: `需要验证码，但自动铸造失败：${String(err?.message ?? err)}`,
        captchaUsed: round > 1,
      }
    }
    if (!param) return { ...last, kind: "captcha", message: "需要验证码，自动铸造返回空 param", captchaUsed: round > 1 }

    const second = await claimOnce(auth, planId, { captchaParam: param, region: cfg?.region ?? region })
    if (second.kind !== "captcha") return { ...second, captchaUsed: true }
    last = second
    // 3007 再来一次：换新码重试；最后一轮还不通过就如实返回
    if (round < MAX_ROUNDS) await new Promise((r) => setTimeout(r, 800))
  }
  return {
    ...last,
    kind: "captcha",
    message: `需要验证码：${last.message || "Captcha verification failed"}（已重铸 ${MAX_ROUNDS} 次仍失败）`,
    captchaUsed: true,
  }
}

/**
 * 验证码铸造的瞬时失败重试。
 *
 * 2026-12-18 实测：用户点「签到」偶发 `sdk-load-failed`——Edge 加载
 * `o.alicdn.com/.../AliyunCaptcha.js` 时遇到 `ERR_CONNECTION_RESET` /
 * `ERR_SSL_BAD_RECORD_MAC_ALERT`（网络抖动），紧接着重开 Edge 两次都成功。
 * 这类失败重开一次窗口即可；真正的「阿里云识别自动化」（sdk-fail /
 * clicked-no-success）不重试，免得白弹窗。
 */
const TRANSIENT_MINT = /sdk-load-failed|sdk-load-timeout|timeout|eproto|econnreset|econnrefused|eai_again|enotfound|devtools|ERR_/i
export async function mintWithRetry(mint, tries = 2) {
  let last
  for (let i = 0; i < tries; i++) {
    try {
      const p = await mint()
      if (p) return p
      last = new Error("自动铸造返回空 param")
    } catch (err) {
      last = err
      if (!TRANSIENT_MINT.test(String(err?.message ?? err)) || i === tries - 1) throw err
      await new Promise((r) => setTimeout(r, 600))
    }
  }
  throw last
}

// ── 按日期枚举探测（notes §10.2/§10.4 的核心修法） ──────────────────────────

/**
 * 生成候选 plan_id：今天 ±probeDays，每天两种写法（带/不带 wk-）。
 *
 * 三期实证（不能照抄上一期）：1119 不带 wk-、1120 带 wk-、1127 不带。
 * 顺序按「最可能先命中」排：今天 → 次日（活动可能后半夜才推）→ 前一日（补领）→ 更远。
 *
 * @param {{ probeDays?: number, now?: Date }} [opts]
 * @returns {string[]}
 */
export function candidatePlanIds(opts = {}) {
  const probeDays = Math.max(0, Math.min(7, Number(opts.probeDays ?? 1)))
  const now = opts.now instanceof Date ? opts.now : new Date()
  // 日期按北京时间算（活动按北京日推），避免 UTC 跨日错位
  const base = new Date(now.toLocaleString("en-US", { timeZone: "Asia/Shanghai" }))

  /** 相对今天的偏移顺序：0, +1, -1, +2, -2 … */
  const offsets = []
  for (let d = 0; d <= probeDays; d++) {
    if (d === 0) offsets.push(0)
    else {
      offsets.push(d)
      offsets.push(-d)
    }
  }

  /** @type {string[]} */
  const out = []
  for (const off of offsets) {
    const day = new Date(base)
    day.setDate(day.getDate() + off)
    const mmdd = `${String(day.getMonth() + 1).padStart(2, "0")}${String(day.getDate()).padStart(2, "0")}`
    // 不带 wk- 优先（1127 期实测是这种），再试带 wk- 的变体（1120 期是那种）
    out.push(`zcode-v3-start-plan-${mmdd}`)
    out.push(`zcode-v3-start-plan-wk-${mmdd}`)
  }
  return out
}

/**
 * 按日期枚举探测领取。
 *
 * 每个候选都要**现铸一个新码**（码是一次性的，notes §10.4），所以这里对「铸造次数」
 * 设了硬上限（默认 4 次 ≈ 今天 ±1 天，每次约 4 秒 + 一个 Edge 窗口）。
 *
 * 一旦出现决定性结果（成功 / 已领过 / 3012 风控 / 3002 频率 / 401）立刻停手：
 * 3012 之后连续重试会把冷却期拉长（magpie 经验：上限 6 小时且翻倍）。
 *
 * @param {any} auth
 * @param {{ mintCaptcha?: (cfg: any) => Promise<string>, probeDays?: number, maxMints?: number, now?: Date, captchaConfig?: any }} [opts]
 * @returns {Promise<{ kind: string, code: number, message: string, planId?: string, plan?: any, mints: number, tried: Array<{planId:string,kind:string,code:number}> }>}
 */
export async function probeClaim(auth, opts = {}) {
  const maxMints = Math.max(1, Math.min(20, Number(opts.maxMints ?? 4)))
  const candidates = candidatePlanIds({ probeDays: opts.probeDays ?? 1, now: opts.now })
  const cfg = opts.captchaConfig ?? (await readCaptchaConfig(auth))
  const mint = opts.mintCaptcha ?? ((c) => mintCaptchaParam({ timeoutMs: 90_000, sceneId: c?.sceneId, prefix: c?.prefix, region: c?.region }))

  /** @type {Array<{planId:string,kind:string,code:number}>} */
  const tried = []
  let mints = 0
  let last = { kind: "not_found", code: 1001, message: "按日期枚举后仍没找到可领的活动" }

  for (const planId of candidates) {
    if (mints >= maxMints) break

    // 每个候选现铸一个码（默认铸造器对瞬时 SDK 加载失败会自动重试一次）
    let param
    try {
      param = await mintWithRetry(() => mint(cfg), opts.mintCaptcha ? 1 : 2)
      mints += 1
    } catch (err) {
      return {
        kind: "captcha",
        code: 3007,
        message: `需要验证码，但自动铸造失败：${String(err?.message ?? err)}`,
        mints,
        tried,
      }
    }
    if (!param) {
      return { kind: "captcha", code: 3007, message: "需要验证码，自动铸造返回空 param", mints, tried }
    }

    let result
    try {
      result = await claimOnce(auth, planId, { captchaParam: param, region: cfg.region })
    } catch (err) {
      last = { kind: "failed", code: 0, message: `领取请求失败：${String(err?.message ?? err)}` }
      tried.push({ planId, kind: "failed", code: 0 })
      continue
    }
    tried.push({ planId, kind: result.kind, code: result.code })
    last = { ...result, planId }

    // 决定性结果 → 停手（尤其 3012 不能连续重试）
    if (STOP_KINDS.has(result.kind)) return { ...last, mints, tried }
    // 1001 不存在 → 继续猜下一个；其余（1004/1005/3001/unknown）也继续试下一个日期
  }

  return { ...last, mints, tried }
}
