import { createHash } from "node:crypto"

import { REGION_SIDS, SERVICE_LOGIN_BASE, pickBootstrap, isUpstreamHost } from "./context.mjs"

export class PassTokenExpired extends Error {
  constructor(message = "passToken 已被 passport 拒绝，需要在桌面客户端重新登录") {
    super(message)
    this.name = "PassTokenExpired"
    this.passTokenExpired = true
  }
}

export function clientSign(nonce, ssecurity) {
  return createHash("sha1").update(`nonce=${nonce}&${ssecurity}`).digest("base64")
}

export function serviceLoginUrl(sid) {
  return `${SERVICE_LOGIN_BASE}/pass/serviceLogin?_locale=zh_CN&_snsNone=true&sid=${encodeURIComponent(sid)}&_json=true`
}

export function parseServiceLogin(text) {
  let s = String(text ?? "").trim()
  if (s.startsWith("&&&START&&&")) s = s.slice("&&&START&&&".length)
  if (s.endsWith("&&&END&&&")) s = s.slice(0, -"&&&END&&&".length)
  s = s.trim()

  const nonceMatch = s.match(/"nonce"\s*:\s*(?:"([^"]*)"|(-?\d+))/)
  const nonce = nonceMatch ? (nonceMatch[1] ?? nonceMatch[2] ?? "") : ""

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

export function parseSetCookies(list) {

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

export async function exchangeServiceToken(bootstrap, sid, opts = {}) {
  if (!sid) throw new Error("这个区域没有实测的 passport sid（只支持 sgp / cn）")
  if (!bootstrap?.length) throw new Error("没有可用的 passToken/userId/cUserId cookies")

  const headers = { cookie: bootstrap.map((c) => `${c.name}=${c.value}`).join("; ") }
  if (opts.userAgent) headers["user-agent"] = opts.userAgent
  const timeout = opts.timeoutMs ?? 15_000

  const p1 = await fetch(serviceLoginUrl(sid), { headers, redirect: "manual", signal: AbortSignal.timeout(timeout) })
  const text = await p1.text()
  if (p1.status !== 200) {
    if (p1.status === 401 || (p1.status >= 300 && p1.status < 400)) {
      throw new PassTokenExpired(`passToken 被 passport 拒绝（serviceLogin HTTP ${p1.status}）`)
    }
    throw new Error(`serviceLogin HTTP ${p1.status}（多半是 cookies 过期了）`)
  }
  const parsed = parseServiceLogin(text)

  const u = new URL(parsed.location)
  u.searchParams.set("clientSign", clientSign(parsed.nonce, parsed.ssecurity))
  const p2headers = opts.userAgent ? { "user-agent": opts.userAgent } : {}
  const p2 = await fetch(u.toString(), { headers: p2headers, redirect: "manual", signal: AbortSignal.timeout(timeout) })
  await p2.arrayBuffer()
  if (p2.status !== 200) throw new Error(`STS HTTP ${p2.status}（clientSign 被拒）`)

  const setCookies = typeof p2.headers.getSetCookie === "function" ? p2.headers.getSetCookie() : []
  const cookies = parseSetCookies(setCookies)
  if (!cookies.some((c) => c.name === "serviceToken")) throw new Error(`STS 没有下发 serviceToken（sid=${sid}）`)
  return { sid, cookies }
}

export function regionCandidates(mode, currentRegion) {
  const pinned = String(mode ?? "").toLowerCase()
  if (pinned && pinned !== "auto" && REGION_SIDS[pinned]) return [pinned]
  const skip = String(currentRegion ?? "").toLowerCase()
  return ["sgp", "cn"].filter((r) => r !== skip)
}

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