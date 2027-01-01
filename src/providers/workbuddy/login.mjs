import { createServer } from "node:http"

import { baseFor, normalizeRegion } from "./context.mjs"
import { loginHeaders } from "./headers.mjs"
import { withTuringDeviceToken } from "./turing.mjs"
import { stringish, truncate, uidFromToken } from "./util.mjs"

const LOGIN_TTL_MS = 5 * 60_000
const POLL_INTERVAL_MS = 1_500
const ACCOUNT_RETRY_DELAYS_MS = [400, 800]

export async function startLogin(opts) {
  const region = normalizeRegion(opts.region)
  const base = baseFor(region)
  const headers = loginHeaders(region)
  await withTuringDeviceToken(headers, { metadata: { region } })
  const timeout = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 30_000

  const res = await fetch(`${base}/v2/plugin/auth/state?platform=${encodeURIComponent(opts.platform)}`, {
    method: "POST",
    headers,
    body: "{}",
    signal: AbortSignal.timeout(timeout),
  })
  const text = await res.text()
  const json = safeJson(text)
  if (!res.ok) throw new Error(`登录入口不可用（HTTP ${res.status}）：${truncate(text, 160)}`)
  const code = Number(json?.code ?? 0)
  if (code !== 0) throw new Error(`登录入口返回 code=${code}：${truncate(json?.msg ?? text, 160)}`)
  const data = json?.data ?? json
  const state = String(data?.state ?? "").trim()
  const authUrl = String(data?.authUrl ?? data?.auth_url ?? "").trim()
  if (!state || !authUrl) throw new Error(`登录入口没有返回 state/authUrl（body=${truncate(text, 200)}）`)
  return { state, authUrl, region, platform: opts.platform }
}

export async function waitForLogin(flow) {
  const base = baseFor(flow.region)
  const headers = loginHeaders(flow.region)
  await withTuringDeviceToken(headers, { metadata: { region: flow.region } })
  const deadline = Date.now() + LOGIN_TTL_MS

  for (;;) {
    if (Date.now() > deadline) {
      throw new Error("登录超时（5 分钟）——请重新点一次登录，并在 5 分钟内完成。")
    }
    if (flow.signal?.aborted) throw new Error("登录已取消。")

    let res
    try {
      res = await fetch(`${base}/v2/plugin/auth/token?state=${encodeURIComponent(flow.state)}`, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(30_000),
      })
    } catch (err) {

      throw new Error(`轮询登录状态失败：${err?.message ?? err}`)
    }
    const text = await res.text()
    if (res.status >= 500) {
      throw new Error(`登录状态接口暂时不可用（HTTP ${res.status}），请过几分钟重试。`)
    }
    if (res.ok) {
      const json = safeJson(text)
      const code = Number(json?.code ?? 0)
      const data = json?.data ?? json
      const accessToken = String(data?.accessToken ?? data?.access_token ?? "").trim()
      if (accessToken) {
        const account = await fetchAccount(base, flow, accessToken)
        return { accessToken, tokens: data, ...account, region: flow.region, platform: flow.platform }
      }
      void code
    }
    await pause(POLL_INTERVAL_MS, flow.signal)
  }
}

async function fetchAccount(base, flow, accessToken) {
  const headers = { ...loginHeaders(flow.region), authorization: `Bearer ${accessToken}` }
  await withTuringDeviceToken(headers, { metadata: { region: flow.region } })
  let lastErr = null
  for (let attempt = 0; attempt <= ACCOUNT_RETRY_DELAYS_MS.length; attempt++) {
    if (attempt > 0) await pause(ACCOUNT_RETRY_DELAYS_MS[attempt - 1], flow.signal)
    let res
    try {
      res = await fetch(`${base}/v2/plugin/login/account?state=${encodeURIComponent(flow.state)}`, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(30_000),
      })
    } catch (err) {
      lastErr = err
      continue
    }
    const text = await res.text()
    if (res.status >= 400) {
      lastErr = new Error(`account HTTP ${res.status}: ${truncate(text, 120)}`)
      continue
    }
    const json = safeJson(text)
    const parsed = readAccount(json?.data ?? json)
    if (parsed.uid) return parsed
    lastErr = new Error("account 响应里没有 uid")
  }

  const uid = uidFromToken(accessToken)
  if (!uid) {
    throw new Error(
      `登录成功但拿不到账号标识（uid）——凭证已扣下不写入（${lastErr?.message ?? "account 端点无 uid"}）。请重试登录。`,
    )
  }
  return { uid, enterpriseId: "", nickname: "" }
}

function readAccount(data) {
  const empty = { uid: "", enterpriseId: "", nickname: "" }
  if (!data || typeof data !== "object") return empty
  const flat = readAccountFields(data)
  if (flat.uid) return flat
  for (const key of ["user", "account", "info", "profile"]) {
    const inner = data[key]
    if (!inner || typeof inner !== "object") continue
    const nested = readAccountFields(inner)
    if (nested.uid) return nested
  }
  return empty
}

function readAccountFields(m) {
  const uid = stringish(m?.uid ?? m?.user_id ?? m?.userId)
  if (!uid) return { uid: "", enterpriseId: "", nickname: "" }
  return {
    uid,
    enterpriseId: stringish(m?.enterpriseId ?? m?.enterprise_id),
    nickname: stringish(m?.nickname ?? m?.nickName ?? m?.name),
  }
}

export function authOf(got) {
  const tokens = got.tokens ?? {}
  const expiresIn = Number(tokens.expiresIn ?? tokens.expires_in ?? 0)
  const expires = Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : 0
  const region = normalizeRegion(got.region)
  const domain = String(tokens.domain ?? tokens.Domain ?? "") || defaultDomainFor(region)
  const nickname = String(got.nickname ?? "").trim()
  return {
    type: "success",
    access: got.accessToken,
    refresh: String(tokens.refreshToken ?? tokens.refresh_token ?? ""),
    expires,
    ...(nickname ? { accountId: nickname } : {}),
    uid: got.uid,
    metadata: {
      uid: got.uid,
      enterpriseId: String(got.enterpriseId ?? ""),
      nickname,
      domain,
      region,
      loginPlatform: got.platform,
    },
  }
}

function defaultDomainFor(region) {
  if (region === "intl") return "codebuddy.ai"
  if (region === "global") return "workbuddy.ai"
  return ""
}

function safeJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function pause(ms, signal) {
  return new Promise((resolve) => {
    const t = setTimeout(done, ms)
    function done() {
      clearTimeout(t)
      signal?.removeEventListener?.("abort", done)
      resolve()
    }
    signal?.addEventListener?.("abort", done, { once: true })
  })
}

function methodFor({ region, platform, label, instructions }) {
  return {
    type: "oauth",
    label,
    async authorize() {

      const flowPromise = startLogin({ region, platform, timeoutMs: 20_000 })
      flowPromise.catch(() => {})

      let landing
      landing = await openRedirector(async () => (await flowPromise).authUrl)
      return {
        url: landing.startUrl,
        method: "auto",
        instructions: `${instructions}（先经过本机 127.0.0.1 的落地页，再跳到厂商登录页）`,
        callback: async () => {
          const flow = await flowPromise
          return authOf(await waitForLogin(flow))
        },
      }
    },
  }
}

export async function openRedirector(next) {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    if (url.pathname !== "/start") {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" })
      res.end("not found")
      return
    }
    Promise.resolve()
      .then(next)
      .then((target) => {
        res.writeHead(302, { location: target, "content-type": "text/plain; charset=utf-8" })
        res.end("")
        closeSoon(server)
      })
      .catch((err) => {
        res.writeHead(500, { "content-type": "text/html; charset=utf-8" })
        res.end(
          "<!doctype html><meta charset=utf-8><title>登录页打不开</title>" +
            "<body style=\"font-family:system-ui;padding:40px\"><h2>登录页打不开</h2><p>" +
            htmlEscape(String(err?.message ?? err)) +
            "</p><p>请回 magpie 重新点一次登录。</p></body>",
        )
        closeSoon(server)
      })
  })
  await new Promise((res, rej) => {
    server.once("error", rej)
    server.listen(0, "127.0.0.1", res)
  })
  if (typeof server.unref === "function") server.unref()
  const port = server.address().port
  const timer = setTimeout(() => server.close(), LOGIN_TTL_MS)
  if (typeof timer.unref === "function") timer.unref()
  return { startUrl: `http://127.0.0.1:${port}/start`, close: () => server.close() }
}

function closeSoon(server) {
  setTimeout(() => {
    try {
      server.close()
    } catch {

    }
  }, 200).unref?.()
}

function htmlEscape(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
}

export function methods() {
  return [
    methodFor({
      region: "cn",
      platform: "CLI",
      label: "CodeBuddy CN 登录（CLI 平台）",
      instructions: "会打开 CodeBuddy CN 登录页；完成后自动拿到凭证，不需要复制任何东西。",
    }),
    methodFor({
      region: "cn",
      platform: "workbuddy",
      label: "WorkBuddy CN 登录（桌面客户端平台）",
      instructions:
        "WorkBuddy 桌面客户端的登录入口，凭证血统与客户端一致（后续聊天带对应客户端请求头）。",
    }),
    methodFor({
      region: "intl",
      platform: "ide",
      label: "CodeBuddy Intl 登录（codebuddy.ai）",
      instructions: "海外版 CodeBuddy（codebuddy.ai）。凭证只对海外网关有效，不能与 CN 账号混用。",
    }),
  ]
}