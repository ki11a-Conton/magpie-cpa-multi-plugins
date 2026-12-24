import { ZCODE_API, ZCODE_APP_VERSION } from "./context.mjs"
import { contextIdentityHeaders, identityConfig } from "./identity.mjs"
import { deviceMidFor } from "./usage.mjs"
import { mintCaptchaParam } from "./captcha.mjs"
import { req } from "../../core/http.mjs"

function platformArg() {
  return process.platform === "win32" ? "windows-x64" : `${process.platform}-${process.arch}`
}

const CAPTCHA_FALLBACK = Object.freeze({ sceneId: "11xygtvd", prefix: "no8xfe", region: "cn" })

function jwtOf(auth) {
  return String(auth?.metadata?.jwt ?? auth?.refresh ?? "").trim()
}

function uidOf(auth) {
  return String(auth?.metadata?.uid ?? auth?.uid ?? "")
}

function discoveryHeaders(auth) {
  const uid = uidOf(auth)
  return {
    ...contextIdentityHeaders(identityConfig(), { deviceMid: deviceMidFor(uid) }),
    authorization: `Bearer ${jwtOf(auth)}`,
    accept: "application/json",
  }
}

function claimHeaders(auth, { captchaParam, region } = {}) {

  const h = {
    authorization: `Bearer ${jwtOf(auth)}`,
    "content-type": "application/json",
    "X-ZCode-App-Version": ZCODE_APP_VERSION,
    "X-Platform": platformArg(),
  }

  const mid = deviceMidFor(uidOf(auth))
  if (mid) h["X-Device-Mid"] = mid
  if (captchaParam) {
    h["X-Aliyun-Captcha-Verify-Param"] = captchaParam
    h["X-Aliyun-Captcha-Verify-Region"] = region ?? CAPTCHA_FALLBACK.region
  }
  return h
}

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

  if (node.startPlanPreview && typeof node.startPlanPreview === "object") {
    const pid = String(node.startPlanPreview.planId ?? node.startPlanPreview.plan_id ?? "").trim()
    if (pid) out.add(pid)
  }
  for (const v of Object.values(node)) {
    if (v && typeof v === "object") findClaimPlanIds(v, out)
  }
  return out
}

function findPreviewPlans(json) {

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

export async function discoverPlans(auth) {
  const headers = discoveryHeaders(auth)

  const byId = new Map()
  const errors = []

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
      if (ids.size === 0 && seq > 0) break
    } catch (err) {
      errors.push(`marketing/touch seq=${seq}: ${String(err?.message ?? err)}`)
      break
    }
  }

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

export async function readCaptchaConfig(auth) {
  try {
    const res = await req(`${ZCODE_API}/client/configs`, { headers: discoveryHeaders(auth), timeoutMs: 15_000 })
    if (res.ok) {
      const cap = res.json?.configs?.captcha ?? res.json?.captcha ?? res.json?.data?.configs?.captcha
      const sceneId = String(cap?.sceneId ?? cap?.scene_id ?? "").trim()
      const prefix = String(cap?.prefix ?? "").trim()
      const region = String(cap?.region ?? "").trim()

      if (sceneId && prefix && region) return { sceneId, prefix, region, source: "configs" }
    }
  } catch {

  }
  return { ...CAPTCHA_FALLBACK, source: "fallback" }
}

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

    case 3002:
      return "rate_limited"
    case 3007:
      return "captcha"

    case 3012:
      return "risk_control"
    case 401:
      return "login_required"
    default:
      return "unknown"
  }
}

const STOP_KINDS = new Set(["ok", "already_claimed", "risk_control", "rate_limited", "login_required"])

function bizCodeOf(json, text) {
  const direct = Number(json?.code)
  if (Number.isFinite(direct)) return direct
  const nested = Number(json?.data?.code)
  if (Number.isFinite(nested)) return nested
  const m = String(text ?? "").match(/"code"\s*:\s*"?(-?\d+)"?/)
  return m ? Number(m[1]) : 0
}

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

export async function claimPlan(auth, planId, opts = {}) {
  const region = opts.region ?? "cn"
  const first = await claimOnce(auth, planId, { region })
  if (first.kind !== "captcha") return { ...first, captchaUsed: false }

  let cfg = opts.captchaConfig
  const mint =
    opts.mintCaptcha ??
    (async () => {
      cfg ??= await readCaptchaConfig(auth).catch(() => CAPTCHA_FALLBACK)
      return mintCaptchaParam({ timeoutMs: 90_000, sceneId: cfg?.sceneId, prefix: cfg?.prefix, region: cfg?.region })
    })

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

    if (round < MAX_ROUNDS) await new Promise((r) => setTimeout(r, 800))
  }
  return {
    ...last,
    kind: "captcha",
    message: `需要验证码：${last.message || "Captcha verification failed"}（已重铸 ${MAX_ROUNDS} 次仍失败）`,
    captchaUsed: true,
  }
}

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

export function candidatePlanIds(opts = {}) {
  const probeDays = Math.max(0, Math.min(7, Number(opts.probeDays ?? 1)))
  const now = opts.now instanceof Date ? opts.now : new Date()

  const base = new Date(now.toLocaleString("en-US", { timeZone: "Asia/Shanghai" }))

  const offsets = []
  for (let d = 0; d <= probeDays; d++) {
    if (d === 0) offsets.push(0)
    else {
      offsets.push(d)
      offsets.push(-d)
    }
  }

  const out = []
  for (const off of offsets) {
    const day = new Date(base)
    day.setDate(day.getDate() + off)
    const mmdd = `${String(day.getMonth() + 1).padStart(2, "0")}${String(day.getDate()).padStart(2, "0")}`

    out.push(`zcode-v3-start-plan-${mmdd}`)
    out.push(`zcode-v3-start-plan-wk-${mmdd}`)
  }
  return out
}

export async function probeClaim(auth, opts = {}) {
  const maxMints = Math.max(1, Math.min(20, Number(opts.maxMints ?? 4)))
  const candidates = candidatePlanIds({ probeDays: opts.probeDays ?? 1, now: opts.now })
  const cfg = opts.captchaConfig ?? (await readCaptchaConfig(auth))
  const mint = opts.mintCaptcha ?? ((c) => mintCaptchaParam({ timeoutMs: 90_000, sceneId: c?.sceneId, prefix: c?.prefix, region: c?.region }))

  const tried = []
  let mints = 0
  let last = { kind: "not_found", code: 1001, message: "按日期枚举后仍没找到可领的活动" }

  for (const planId of candidates) {
    if (mints >= maxMints) break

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

    if (STOP_KINDS.has(result.kind)) return { ...last, mints, tried }

  }

  return { ...last, mints, tried }
}
