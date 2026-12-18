// The serviceLogin → STS exchange: turns an adopted desktop session into a live
// upstream ticket.
//
//   P1  GET {passport}/pass/serviceLogin?_locale=zh_CN&_snsNone=true&sid=<sid>&_json=true
//       Cookie: passToken; userId; cUserId [; uLocale]
//       → 200 text/plain "&&&START&&&{code,ssecurity,nonce,location}&&&END&&&"
//   P2  GET <location>&clientSign=<urlencode(base64(sha1("nonce="+nonce+"&"+ssecurity)))>
//       (deliberately cookieless)
//       → Set-Cookie: serviceToken, userId, <sid>_ph, <sid>_slh
//
// Ported from `plugins/mimo/exchange.go` (MIT). Two wire facts that bite:
//   · `nonce` arrives as a bare JSON *number* with 19 digits — past float64's
//     mantissa. Parsing it with JSON.parse rounds it and the signature stops
//     matching, so the literal digits are extracted from the raw text.
//   · P1 must not follow redirects: a 3xx is a rejection we want to see raw,
//     not a login page to parse.

import { createHash } from "node:crypto"

import { REGION_SIDS, SERVICE_LOGIN_BASE, pickBootstrap, isUpstreamHost } from "./context.mjs"

export class PassTokenExpired extends Error {
  constructor(message = "passToken 已被 passport 拒绝，需要在桌面客户端重新登录") {
    super(message)
    this.name = "PassTokenExpired"
    this.passTokenExpired = true
  }
}

/** P2 proof: base64(sha1("nonce=" + nonce + "&" + ssecurity)).
 *
 * ⚠ 不在这里 encodeURIComponent：调用方用 `URLSearchParams.set`，它会自己编码。
 *   提前编码一次 + set 再编码一次 = 双重编码（实测 `%3D` 变 `%253D`），上游验签必失败。
 *   Go 源是 `url.QueryEscape` + 手动 `&clientSign=` 拼接，不经过 url.Values；
 *   这里等价的做法是「给未编码值，让 URLSearchParams 编码」。
 */
export function clientSign(nonce, ssecurity) {
  return createHash("sha1").update(`nonce=${nonce}&${ssecurity}`).digest("base64")
}

export function serviceLoginUrl(sid) {
  return `${SERVICE_LOGIN_BASE}/pass/serviceLogin?_locale=zh_CN&_snsNone=true&sid=${encodeURIComponent(sid)}&_json=true`
}

/**
 * Parse the `&&&START&&&…&&&END&&&` passport payload.
 * @returns {{ code: number|string, ssecurity: string, nonce: string, location: string }}
 */
export function parseServiceLogin(text) {
  let s = String(text ?? "").trim()
  if (s.startsWith("&&&START&&&")) s = s.slice("&&&START&&&".length)
  if (s.endsWith("&&&END&&&")) s = s.slice(0, -"&&&END&&&".length)
  s = s.trim()

  // The nonce must survive verbatim: keep its literal digits.
  const nonceMatch = s.match(/"nonce"\s*:\s*(?:"([^"]*)"|(-?\d+))/)
  const nonce = nonceMatch ? (nonceMatch[1] ?? nonceMatch[2] ?? "") : ""

  /** @type {any} */
  let parsed
  try {
    parsed = JSON.parse(s)
  } catch (err) {
    throw new Error(`serviceLogin 响应不是 JSON：${String(err?.message ?? err)}`)
  }

  const code = parsed?.code
  if (code !== undefined && code !== null && code !== "" && code !== 0 && code !== "0") {
    throw new PassTokenExpired(`passToken 被 passport 拒绝（code ${code}）`)
  }
  const ssecurity = String(parsed?.ssecurity ?? "")
  const location = String(parsed?.location ?? "")
  if (!ssecurity || !nonce || !location) throw new Error("serviceLogin 响应缺 ssecurity / nonce / location")
  return { code: code ?? 0, ssecurity, nonce, location }
}

/** `Set-Cookie` header strings → jar rows (domain defaulted to the upstream host). */
export function parseSetCookies(list) {
  /** @type {{name:string,value:string,domain:string,path:string,expires:number,secure:boolean,httpOnly:boolean}[]} */
  const out = []
  for (const raw of list ?? []) {
    const parts = String(raw).split(";")
    const first = parts.shift() ?? ""
    const eq = first.indexOf("=")
    if (eq <= 0) continue
    const name = first.slice(0, eq).trim()
    const value = first.slice(eq + 1).trim()
    if (!name || !value) continue
    let domain = ""
    let path = "/"
    let expires = 0
    let secure = false
    let httpOnly = false
    for (const attr of parts) {
      const [k, ...rest] = attr.split("=")
      const key = k.trim().toLowerCase()
      const v = rest.join("=").trim()
      if (key === "domain") {
        const d = v.replace(/^\./, "").toLowerCase()
        domain = d === "xiaomimimo.com" ? ".xiaomimimo.com" : "." + d
      } else if (key === "path" && v) path = v
      else if (key === "expires" && v) {
        const t = Date.parse(v)
        if (!Number.isNaN(t)) expires = Math.floor(t / 1000)
      } else if (key === "max-age" && v) {
        const n = Number(v)
        if (Number.isFinite(n)) expires = Math.floor(Date.now() / 1000) + n
      } else if (key === "secure") secure = true
      else if (key === "httponly") httpOnly = true
    }
    out.push({ name, value, domain: domain || ".xiaomimimo.com", path, expires, secure, httpOnly })
  }
  return out
}

/**
 * One P1+P2 mint.
 * @param {{name:string,value:string}[]} bootstrap passToken/userId/cUserId[/uLocale]
 * @param {string} sid passport service id (mimosgp / mimopc)
 * @param {{ userAgent?: string, timeoutMs?: number }} [opts]
 */
export async function exchangeServiceToken(bootstrap, sid, opts = {}) {
  if (!sid) throw new Error("这个区域没有实测的 passport sid（只支持 sgp / cn）")
  if (!bootstrap?.length) throw new Error("没有可用的 passToken/userId/cUserId cookies")

  const headers = { cookie: bootstrap.map((c) => `${c.name}=${c.value}`).join("; ") }
  if (opts.userAgent) headers["user-agent"] = opts.userAgent
  const timeout = opts.timeoutMs ?? 15_000

  // P1 — no redirect following.
  const p1 = await fetch(serviceLoginUrl(sid), { headers, redirect: "manual", signal: AbortSignal.timeout(timeout) })
  const text = await p1.text()
  if (p1.status !== 200) {
    if (p1.status === 401 || (p1.status >= 300 && p1.status < 400)) {
      throw new PassTokenExpired(`passToken 被 passport 拒绝（serviceLogin HTTP ${p1.status}）`)
    }
    throw new Error(`serviceLogin HTTP ${p1.status}（多半是 cookies 过期了）`)
  }
  const parsed = parseServiceLogin(text)

  // P2 — cookieless by design.
  const u = new URL(parsed.location)
  u.searchParams.set("clientSign", clientSign(parsed.nonce, parsed.ssecurity))
  const p2headers = opts.userAgent ? { "user-agent": opts.userAgent } : {}
  const p2 = await fetch(u.toString(), { headers: p2headers, redirect: "manual", signal: AbortSignal.timeout(timeout) })
  await p2.arrayBuffer() // body discarded; the answer is the Set-Cookie headers
  if (p2.status !== 200) throw new Error(`STS HTTP ${p2.status}（clientSign 被拒）`)

  const setCookies = typeof p2.headers.getSetCookie === "function" ? p2.headers.getSetCookie() : []
  const cookies = parseSetCookies(setCookies)
  if (!cookies.some((c) => c.name === "serviceToken")) throw new Error(`STS 没有下发 serviceToken（sid=${sid}）`)
  return { sid, cookies }
}

/** Which regions to try, in order. A region that just failed is skipped once. */
export function regionCandidates(mode, currentRegion) {
  const pinned = String(mode ?? "").toLowerCase()
  if (pinned && pinned !== "auto" && REGION_SIDS[pinned]) return [pinned]
  const skip = String(currentRegion ?? "").toLowerCase()
  return ["sgp", "cn"].filter((r) => r !== skip)
}

/**
 * Re-mint a cookie-lane credential. Mutates and returns `cred`.
 * Throws `PassTokenExpired` when the account itself has to sign in again.
 */
export async function mintCredential(cred, opts = {}) {
  const bootstrap = pickBootstrap(cred?.cookies)
  if (!bootstrap.some((c) => c?.name === "passToken" && String(c?.value ?? "").trim())) {
    throw new PassTokenExpired("凭证里没有 passToken（需要重新导入桌面登录态）")
  }

  let lastErr
  for (const region of regionCandidates(opts.regionMode, cred.region)) {
    const sid = REGION_SIDS[region]
    try {
      const res = await exchangeServiceToken(bootstrap, sid, { userAgent: opts.userAgent, timeoutMs: opts.timeoutMs })
      return mergeMinted(cred, res)
    } catch (err) {
      if (err instanceof PassTokenExpired) throw err
      lastErr = err
    }
  }
  throw lastErr ?? new Error("兑换 serviceToken 失败")
}

/** Fold a mint into the credential: superseded rows go, fresh rows land. */
export function mergeMinted(cred, res) {
  const superseded = new Set(["serviceToken", `${res.sid}_ph`, `${res.sid}_slh`])
  const kept = (cred.cookies ?? []).filter((c) => {
    if (c?.name === "userId" && isUpstreamHost(c.domain)) return false
    if (superseded.has(c?.name) && isUpstreamHost(c.domain)) return false
    return true
  })
  cred.cookies = [...kept, ...res.cookies]
  cred.region = regionForSid(res.sid)
  cred.sid = res.sid
  cred.exchangedAt = Math.floor(Date.now() / 1000)
  return cred
}

export function regionForSid(sid) {
  if (sid === "mimosgp") return "sgp"
  if (sid === "mimopc") return "cn"
  return ""
}