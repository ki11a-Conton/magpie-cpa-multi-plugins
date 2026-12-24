import { createServer } from "node:http"
import { generateKeyPairSync } from "node:crypto"

import { CN, INTL, VARIANT, authFromFor, clientIdFor, deviceNameFor, platformCodeFor, variantOf } from "./context.mjs"
import { newDeviceId, newLoginTraceId, newMachineId, parseJson, pkcePair, stringish, truncate } from "./util.mjs"
import { oauthHeaders } from "./headers.mjs"

const LOGIN_TTL_MS = 15 * 60_000

export function newDeviceIdentity(variant) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  return {

    deviceId: newDeviceId(variant),
    machineId: newMachineId(variant),
    devicePublicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
    devicePrivateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    variant,
  }
}

export function buildVerificationUri(loginHost, p) {
  const host = ensureHttps(loginHost)
  const encode = (v) => encodeURIComponent(String(v ?? ""))
  const params = [
    ["login_version", "1", false],
    ["auth_from", p.authFrom, false],
    ["login_channel", "native_ide", false],
    ["plugin_version", p.pluginVersion, true],
    ["auth_type", "local", false],
    ["client_id", p.clientId, false],
    ["redirect", "0", false],
    ["login_trace_id", p.loginTraceId, true],
    ["auth_callback_url", p.callbackUrl, false],
    ["machine_id", p.machineId, true],
    ["device_id", p.deviceId, true],
    ["x_device_id", p.deviceId, true],
    ["x_machine_id", p.machineId, true],
    ["x_device_brand", p.deviceBrand, true],
    ["x_device_type", p.deviceType, true],
    ["x_os_version", p.osVersion, true],
    ["x_env", p.env, true],
    ["x_app_version", p.appVersion, true],
    ["x_app_type", p.appType, true],
    ["code_challenge", p.codeChallenge, true],
    ["code_challenge_method", "S256", false],
  ]
  if (p.hideSaasLogin) params.push(["hide_saas_login", "true", false])
  const query = params.map(([k, v, enc]) => `${k}=${enc ? encode(v) : v}`).join("&")
  return `${host}/authorization?${query}`
}

export function ensureHttps(raw) {
  const s = String(raw ?? "").trim()
  if (!s) return ""
  if (/^https?:\/\//i.test(s)) return s.replace(/\/+$/, "")
  return `https://${s.replace(/^\/+/, "")}`.replace(/\/+$/, "")
}

export function extractLoginHost(body) {
  const candidates = ["LoginHost", "loginHost", "LoginURL", "loginUrl", "login_url"]
  const read = (obj) => {
    if (!obj || typeof obj !== "object") return ""
    for (const k of candidates) {
      const v = stringish(obj[k])
      if (v) return v
    }
    return ""
  }
  const top = read(body)
  if (top) return top
  for (const wrap of ["Result", "result", "data"]) {
    const hit = read(body?.[wrap])
    if (hit) return hit
    const nested = read(body?.[wrap]?.Result ?? body?.[wrap]?.result)
    if (nested) return nested
  }
  return ""
}

export async function requestLoginGuidance(variant, loginTraceId, budgetMs = 5_000) {
  const endpoints = variant === "intl" ? INTL.loginGuidance : CN.loginGuidance
  const body = JSON.stringify({ loginTraceID: loginTraceId, login_trace_id: loginTraceId })
  const ua = "Trae/1.0.0 antigravity-cockpit-tools"
  const deadline = Date.now() + Math.max(50, Number(budgetMs) || 0)
  for (const endpoint of endpoints) {
    const left = deadline - Date.now()
    if (left <= 0) break
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: oauthHeaders(ua),
        body,
        signal: AbortSignal.timeout(left),
      })
      if (!res.ok) continue
      const host = extractLoginHost(parseJson(await res.text()))
      if (host) return ensureHttps(host)
    } catch {

    }
  }
  return ensureHttps(variant === "intl" ? INTL.oauthHost : CN.defaultHost)
}

export async function openCallbackListener(opts) {
  const expectedPath = opts.expectedPath ?? "/authorize"

  let resolve

  let reject
  const done = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1")

    if (url.pathname === "/start" && typeof opts.startUrl === "function") {
      Promise.resolve()
        .then(() => opts.startUrl())
        .then((target) => {
          res.writeHead(302, { location: target, "content-type": "text/plain; charset=utf-8" })
          res.end("")
        })
        .catch((err) => {
          res.writeHead(500, { "content-type": "text/html; charset=utf-8" })
          res.end(
            "<!doctype html><meta charset=utf-8><title>登录页打不开</title>" +
              "<body style=\"font-family:system-ui;padding:40px\"><h2>登录页打不开</h2><p>" +
              htmlEscape(String(err?.message ?? err)) +
              "</p><p>请回 magpie 重新点一次登录。</p></body>",
          )
        })
      return
    }

    if (url.pathname !== expectedPath) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" })
      res.end("not found")
      return
    }
    const params = Object.fromEntries(url.searchParams.entries())
    let authCode = params.authCode ?? params.auth_code ?? params.AuthCode ?? params.authorization_code ?? params.code ?? ""
    if (!authCode) {
      for (const key of ["authCodeInfo", "auth_code_info", "AuthCodeInfo"]) {
        const info = parseJson(params[key])
        const candidate = stringish(info?.authCode ?? info?.auth_code ?? info?.AuthCode ?? info?.authorization_code ?? info?.code)
        if (candidate) {
          authCode = candidate
          break
        }
      }
    }
    const codeVerifier = params.codeVerifier ?? params.code_verifier ?? ""
    const userTag = params.userTag ?? params.user_tag ?? ""
    const userInfo = parseUserInfoParam(params.userInfo)
    if (!authCode) {
      res.writeHead(400, { "content-type": "text/html; charset=utf-8" })
      res.end("<!doctype html><meta charset=utf-8><p>回调里没有 authCode，请重新登录。</p>")
      reject(new Error("回调里没有 authCode"))
      return
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
    res.end(
      "<!doctype html><meta charset=utf-8><title>Trae 登录完成</title>" +
        "<body style=\"font-family:system-ui;padding:40px\"><h2>登录完成</h2>" +
        "<p>可以关闭这个页面，回到 magpie。</p></body>",
    )
    resolve({ authCode, codeVerifier, userTag, userInfo })
  })

  await new Promise((res, rej) => {
    server.once("error", rej)
    server.listen(0, "127.0.0.1", res)
  })

  if (typeof server.unref === "function") server.unref()
  const port = server.address().port
  const timer = setTimeout(() => {
    try {
      reject(new Error("登录超时（15 分钟）"))
    } finally {
      server.close()
    }
  }, LOGIN_TTL_MS)
  if (typeof timer.unref === "function") timer.unref()

  done.finally(() => {
    clearTimeout(timer)
    setTimeout(() => server.close(), 200).unref?.()
  }).catch(() => {})

  const origin = `http://127.0.0.1:${port}`
  return {
    origin,
    startUrl: `${origin}/start`,
    callbackUrl: `${origin}${expectedPath}`,
    done,
    close: () => server.close(),
  }
}

function parseUserInfoParam(raw) {
  const input = String(raw ?? "")
  if (!input) return null
  const candidates = [input]
  try {
    const decoded = decodeURIComponent(input)
    if (decoded !== input) candidates.push(decoded)
  } catch {

  }
  for (const candidate of candidates) {
    const texts = [candidate]
    try {
      texts.push(Buffer.from(candidate, "base64").toString("utf8"))
    } catch {

    }
    for (const text of texts) {
      try {
        let value = JSON.parse(text)
        if (typeof value === "string") value = JSON.parse(value)
        if (value && typeof value === "object" && !Array.isArray(value)) return value
      } catch {

      }
    }
  }
  return null
}

function htmlEscape(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
}

export async function exchangeToken(urls, body, ua) {

  const errors = []
  const payload = JSON.stringify(body)
  for (const url of urls) {
    let res
    try {
      res = await fetch(url, {
        method: "POST",
        headers: oauthHeaders(ua),
        body: payload,
        signal: AbortSignal.timeout(30_000),
      })
    } catch (err) {
      errors.push(`${url} => ${err?.message ?? err}`)
      continue
    }
    const text = await res.text()
    if (res.status >= 400) {
      errors.push(`${url} => HTTP ${res.status} ${truncate(text, 120)}`)

      if (volcengineErrorCode(text)) break
      continue
    }
    const tokens = parseExchangeTokens(parseJson(text))
    if (tokens.accessToken || tokens.refreshToken) return tokens
    errors.push(`${url} => 响应里没有 token（${truncate(text, 120)}）`)
  }
  throw new Error(`ExchangeToken 全部失败：${errors.join(" | ")}`)
}

function volcengineErrorCode(text) {
  const json = parseJson(text)
  const c = json?.ResponseMetadata?.Error?.Code
  return typeof c === "string" || typeof c === "number" ? String(c) : ""
}

export function parseExchangeTokens(json) {
  const r = json?.Result ?? json?.result ?? json?.data?.Result ?? json ?? {}
  const accessToken = stringish(r.Token ?? r.token ?? r.AccessToken ?? r.accessToken)
  const refreshToken = stringish(r.RefreshToken ?? r.refreshToken)
  const expireAt = Number(r.TokenExpireAt ?? r.tokenExpireAt ?? 0)
  const expireIn = Number(r.TokenExpireDuration ?? r.tokenExpireDuration ?? r.expiresIn ?? 0)
  const refreshExpireAt = Number(r.RefreshExpireAt ?? 0)
  const userId = stringish(r.UserID ?? r.userId)
  return {
    accessToken,
    refreshToken,
    userId,
    expiresAt: normalizeExpiry(expireAt, expireIn),
    refreshExpiresAt: normalizeExpiry(refreshExpireAt, 0),
  }
}

export function normalizeExpiry(expireAt, expireIn) {
  const abs = Number(expireAt) || 0
  if (abs > 1e12) return abs
  if (abs > 1e9) return abs * 1000
  const rel = Number(expireIn) || 0
  if (rel > 0) return Date.now() + rel * 1000
  if (abs > 0) return Date.now() + abs * 1000
  return 0
}

export async function getUserInfo(authLike) {
  const variant = variantOf(authLike)
  const token = String(authLike?.access ?? "")
  const body = JSON.stringify({ ReqSource: "IDE", IDEVersion: variant === "intl" ? "3.5.66" : CN.ideVersion })
  const options =
    variant === "intl"
      ? [INTL.oauthHost, ...INTL.accountOrigins]
      : [CN.defaultHost, "https://api.trae.com.cn", "https://www.trae.cn"]
  for (const host of options) {
    try {
      const res = await fetch(`${ensureHttps(host)}${variant === "intl" ? INTL.epUserInfo : CN.epUserInfo}`, {
        method: "POST",
        headers: { ...oauthHeaders(variant === "intl" ? "Trae/3.5.66" : `Trae/${CN.ideVersion}`), "x-cloudide-token": token },
        body,
        signal: AbortSignal.timeout(15_000),
      })
      if (!res.ok) continue
      const json = parseJson(await res.text())
      const got = readUserInfo(json)
      if (got.uid || got.nickname || got.enterpriseId) return got
    } catch {

    }
  }
  return { uid: "", nickname: "", enterpriseId: "" }
}

function readUserInfo(json) {
  const candidates = [json?.Result, json?.result, json?.data?.Result, json?.data, json]
  for (const c of candidates) {
    if (!c || typeof c !== "object") continue
    const uid = stringish(c.UID ?? c.uid ?? c.UserID ?? c.userId ?? c.user_id)
    const nickname = stringish(c.Nickname ?? c.nickname ?? c.ScreenName ?? c.screenName ?? c.UserName ?? c.userName ?? c.name)
    const enterpriseId = stringish(c.EnterpriseID ?? c.enterpriseId ?? c.enterprise_id)
    if (uid || nickname || enterpriseId) return { uid, nickname, enterpriseId }
  }
  return { uid: "", nickname: "", enterpriseId: "" }
}

export function verificationUrl(p) {
  return buildVerificationUri(p.loginHost, {
    authFrom: authFromFor(p.variant),
    pluginVersion: "1.0.0",
    clientId: clientIdFor(p.variant),
    loginTraceId: p.traceId,
    callbackUrl: p.callbackUrl,
    machineId: p.device.machineId,
    deviceId: p.device.deviceId,
    deviceBrand: CN.deviceBrand,
    deviceType: "windows",
    osVersion: CN.osVersion,
    env: "prod",
    appVersion: p.variant === "intl" ? "3.5.66" : CN.ideVersion,
    appType: "trae",
    codeChallenge: p.challenge,
    hideSaasLogin: p.variant === "solo",
  })
}

export function exchangeUrlsFor(variant, loginHost) {

  const urls = variant === "intl"
    ? INTL.accountOrigins.map((o) => `${o}/trae/api/v3/oauth/ExchangeToken`)
    : [
        "https://api.trae.cn/trae/api/v3/oauth/ExchangeToken",
        "https://api.trae.com.cn/trae/api/v3/oauth/ExchangeToken",
      ]

  const host = ensureHttps(loginHost)
  if (host) {
    const bare = host.replace(/^https?:\/\//, "")
    urls.push(`${host}/trae/api/v3/oauth/ExchangeToken`)
    if (bare.startsWith("www.")) urls.push(`https://api.${bare.slice(4)}/trae/api/v3/oauth/ExchangeToken`)
  }
  if (variant !== "intl") urls.push("https://www.trae.cn/trae/api/v3/oauth/ExchangeToken")
  return [...new Set(urls)]
}

export function buildDeviceInfo(device, variant) {
  return {
    DeviceID: device.deviceId,
    MachineID: device.machineId,
    PlatformCode: platformCodeFor(variant),
    DeviceType: "PC",
    DeviceName: deviceNameFor(variant),
    DeviceModel: CN.deviceBrand,
    ClientVersion: variant === "intl" ? "3.5.66" : CN.ideVersion,
    DevicePublicKey: device.devicePublicKey,
    DeviceBrand: "Microsoft",
    DeviceCPU: "",
    OSInfo: "windows",
    OSVersion: CN.osVersion,
  }
}

function methodFor(p) {
  return {
    type: "oauth",
    label: p.label,
    async authorize() {
      const traceId = newLoginTraceId()
      const { verifier, challenge } = pkcePair()
      const device = newDeviceIdentity(p.variant)

      const guidance = requestLoginGuidance(p.variant, traceId, 15_000)

      let loginHost = ""

      let listener
      listener = await openCallbackListener({
        startUrl: async () => {
          loginHost = await guidance
          return verificationUrl({
            variant: p.variant,
            callbackUrl: listener.callbackUrl,
            device,
            traceId,
            challenge,
            loginHost,
          })
        },
      })

      return {
        url: listener.startUrl,
        method: "auto",
        instructions: `${p.instructions}（先经过本机 127.0.0.1 的落地页，再跳到厂商登录页）`,
        callback: async () => {
          const cb = await listener.done
          const host = loginHost || (await guidance)
          const tokens = await exchangeToken(
            exchangeUrlsFor(p.variant, host),
            {
              ClientID: clientIdFor(p.variant),
              AuthCode: cb.authCode,
              CodeVerifier: verifier,
              DeviceInfo: buildDeviceInfo(device, p.variant),
              IDEVersion: p.variant === "intl" ? "3.5.66" : CN.ideVersion,
            },
            `Trae/${CN.ideVersion}`,
          )
          if (!tokens.accessToken) throw new Error("ExchangeToken 没有给出 access token——请重试登录")
          const profile = await getUserInfo({ access: tokens.accessToken, metadata: { variant: p.variant } })
          const uid = profile.uid || cb.userInfo?.UID || cb.userInfo?.uid || cb.userInfo?.UserID || cb.userInfo?.userId || tokens.userId || ""
          if (!uid) throw new Error("登录成功但拿不到账号标识（uid）——凭证已扣下不写入，请重试")
          return authOf({
            variant: p.variant,
            access: tokens.accessToken,
            refresh: tokens.refreshToken,
            expires: tokens.expiresAt,
            uid,
            nickname:
              profile.nickname ||
              stringish(cb.userInfo?.Nickname ?? cb.userInfo?.nickname ?? cb.userInfo?.ScreenName ?? cb.userInfo?.screenName),
            enterpriseId: profile.enterpriseId,
            device,
            loginHost: host,
          })
        },
      }
    },
  }
}

export function authOf(got) {
  const variant = got.variant
  const expires = Number(got.expires) || 0
  const nickname = String(got.nickname ?? "").trim()
  return {
    type: "success",
    access: got.access,
    refresh: got.refresh,
    expires,
    ...(nickname ? { accountId: nickname } : {}),
    uid: got.uid,
    metadata: {
      uid: got.uid,
      nickname,
      enterpriseId: String(got.enterpriseId ?? ""),
      variant,
      domain: variant === "intl" ? "trae.ai" : "trae.cn",
      apiHost: ensureHttps(variant === "intl" ? INTL.oauthHost : CN.defaultHost),
      deviceId: got.device?.deviceId ?? "",
      machineId: got.device?.machineId ?? "",
      devicePublicKey: got.device?.devicePublicKey ?? "",
      devicePrivateKey: got.device?.devicePrivateKey ?? "",
      ...(variant === "intl" ? { region: "US-East", webOrigin: INTL.webOrigin } : {}),
    },
  }
}

export function methods() {
  return [
    methodFor({
      variant: VARIANT.cn,
      label: "Trae CN 登录（Trae Code）",
      instructions:
        "会打开 trae.cn 登录页并在本机 127.0.0.1 接收回调；登录完成后插件自动拿到凭证。",
    }),
    methodFor({
      variant: VARIANT.solo,
      label: "Trae SOLO CN 登录（Trae Work / SOLO）",
      instructions: "Trae SOLO（Trae Work CN）登录。凭证的 client_id 与谱系绑定，不能与 Trae CN 混用。",
    }),
    methodFor({
      variant: VARIANT.intl,
      label: "Trae Intl 登录（trae.ai）",
      instructions: "海外版 Trae（trae.ai）。聊天走 Web SOLO remote 协议，模型 id 带 -intl 后缀。",
    }),
  ]
}