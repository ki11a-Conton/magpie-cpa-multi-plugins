// 登录：浏览器 OAuth（服务端发 state，客户端轮询）。
//
// 流程（oauth.go:141-296）：
//   1. POST {base}/v2/plugin/auth/state?platform={platform}  body "{}"
//      → data.{state, authUrl}
//   2. 浏览器打开 authUrl，用户在厂商页面登录
//   3. GET  {base}/v2/plugin/auth/token?state={state}
//      → 业务码非 0 / 4xx = 还在等；data.{accessToken, refreshToken, expiresIn, domain}
//   4. GET  {base}/v2/plugin/login/account?state={state}（Bearer）
//      → uid / enterpriseId / nickname，拿不到就从 JWT claims 兜底
//
// 依据：oauth.go:141-461；PROTOCOL.md §codebuddy-cn。
//
// ⚠ 两条 magpie 规矩与这里的关系：
//   · `authorize()` 不许**等用户**，也不该等网络 —— 轮询、换 token、取账号全在 `callback()`。
//   · authUrl 是服务端发的 state 派生的，所以 authorize 里**后台**发起 auth/state，
//     先把用户带到本机落地页（`/start`），落地页再 302 到真正的 authUrl。
//     authorize 因此只等一次本地 bind（~1ms）。

import { createServer } from "node:http"

import { baseFor, normalizeRegion } from "./context.mjs"
import { loginHeaders } from "./headers.mjs"
import { stringish, truncate, uidFromToken } from "./util.mjs"

const LOGIN_TTL_MS = 5 * 60_000
const POLL_INTERVAL_MS = 1_500
const ACCOUNT_RETRY_DELAYS_MS = [400, 800]

/**
 * 调 auth/state 拿 {state, authUrl}。
 * @param {{ region: string, platform: string, timeoutMs?: number }} opts
 */
export async function startLogin(opts) {
  const region = normalizeRegion(opts.region)
  const base = baseFor(region)
  const headers = loginHeaders(region)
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

/**
 * 轮询到登录完成。只在 `callback()` 里调用。
 * @param {{ state: string, region: string, platform: string, signal?: AbortSignal }} flow
 */
export async function waitForLogin(flow) {
  const base = baseFor(flow.region)
  const headers = loginHeaders(flow.region)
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
      // 传输层失败不是「还在等」：直接报，别让用户对着转圈等 5 分钟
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

/** 登录账号信息（oauth.go:322-408）：登录刚完成时 account 端点会 401 一小会儿，重试。 */
async function fetchAccount(base, flow, accessToken) {
  const headers = { ...loginHeaders(flow.region), authorization: `Bearer ${accessToken}` }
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
  // 身份兜底：access token 的 claims（oauth.go:232-238）
  const uid = uidFromToken(accessToken)
  if (!uid) {
    throw new Error(
      `登录成功但拿不到账号标识（uid）——凭证已扣下不写入（${lastErr?.message ?? "account 端点无 uid"}）。请重试登录。`,
    )
  }
  return { uid, enterpriseId: "", nickname: "" }
}

/** 容忍扁平 / {user|account|info|profile} 嵌套两种形状（oauth.go:365-408）。 */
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

/**
 * 登录成功后交给 magpie 的账号对象。
 * `accountId` 是**卡片上的名字**（昵称/邮箱），`uid` 是内部身份 —— 拿不到名字就留空，不编。
 * @param {any} got
 */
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

/**
 * 一个登录按钮：realm + 平台组合。
 *
 * `authorize()` 不等网络：auth/state 丢后台，先把用户带到本机落地页
 * （`/start`），落地页再 302 到服务端发的 authUrl。用户看到的仍是
 * 「点一下 → 厂商登录页」，但插件侧 authorize 是立即返回的（HOOKS 陷阱 1）。
 */
function methodFor({ region, platform, label, instructions }) {
  return {
    type: "oauth",
    label,
    async authorize() {
      // 后台跑；失败在落地页/回调里各自报错
      const flowPromise = startLogin({ region, platform, timeoutMs: 20_000 })
      flowPromise.catch(() => {})
      /** @type {any} */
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

/**
 * 本地落地页：`GET /start` → 302 到 next()。只为「authorize 不等网络」存在。
 * @param {() => Promise<string>} next
 */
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
      /* 已经关了 */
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

/**
 * `auth.methods`：三种登录按钮。
 *
 * 源的 login_region / login_platform 是两个配置项，而 magpie 的登录方式是按钮，
 * 所以拆成三个方法而不是做一个下拉框。
 */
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