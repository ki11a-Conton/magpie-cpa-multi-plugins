// 登录：本地回环监听 + PKCE + ExchangeToken。
//
// Trae 的登录页**硬校验**回调地址的形状：
//   /^http:\/\/127\.0\.0\.1:(\d+)\/authorize$/
// 任何其它 host/路径都会在登录 UI 出现之前就显示「登录失败/网络错误」
// （main.go:925-934，CN 与 Intl 两套页面实测一致）。所以这里必须自己起一个
// 回环 HTTP 监听，而不是用宿主的资源回调路由。
//
// 流程：
//   1. 起 127.0.0.1:<随机端口>/authorize 监听
//   2. POST GetLoginGuidance → LoginHost（失败降级到默认 host，源里也这么做）
//   3. 拼 authorization?…（19 个参数，顺序敏感：auth_callback_url 不编码）
//   4. 用户在浏览器登录 → 页面 302 到 /authorize?authCode=…&codeVerifier=…
//   5. POST ExchangeToken（多源回退）→ Token/RefreshToken/ExpireAt
//   6. POST GetUserInfo → uid/nickname
//
// ⚠ `authorize()` 里只有**本地 bind + 一次 guidance**（1.2 秒预算，失败也有兜底），
//   等用户、换 token 全在 `callback()`。绑定端口不是网络请求，但它必须发生在
//   authorize —— 因为回调 URL 是登录 URL 的一部分。
//
// 依据：main.go:905-1011,1308-1560、oauth_fallback.go:31-150,336-350、
//       intl_main.go:500-640、intl_oauth_fallback.go:34-266、device_identity.go。

import { createServer } from "node:http"
import { createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto"

import { CN, INTL, VARIANT, authFromFor, clientIdFor, deviceNameFor, platformCodeFor, variantOf } from "./context.mjs"
import { newDeviceId, newLoginTraceId, newMachineId, parseJson, pkcePair, stringish, truncate } from "./util.mjs"
import { oauthHeaders } from "./headers.mjs"

const LOGIN_TTL_MS = 15 * 60_000

/** 一套设备身份（每次登录新铸，随后随凭证落盘）。 */
export function newDeviceIdentity(variant) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  return {
    // 形状按谱系走：CN/SOLO = 15 位数字 + 64 hex，Intl = 19 位 + 32 hex。
    // 旧形状（16 位数字 + UUID）会让 CN 模型服务答流内 4011，见 device.mjs。
    deviceId: newDeviceId(variant),
    machineId: newMachineId(variant),
    devicePublicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
    devicePrivateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    variant,
  }
}

/** 生成一个「authorization?…」URL：参数顺序与源逐条一致，回调串不编码。 */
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
    ["auth_callback_url", p.callbackUrl, false], // 源里刻意不编码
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

/** 裸域名补 https（源里 ensureHTTPSScheme：缺了会被浏览器当相对路径）。 */
export function ensureHttps(raw) {
  const s = String(raw ?? "").trim()
  if (!s) return ""
  if (/^https?:\/\//i.test(s)) return s.replace(/\/+$/, "")
  return `https://${s.replace(/^\/+/, "")}`.replace(/\/+$/, "")
}

/**
 * 从 GetLoginGuidance 的响应里取登录 host（源里检查多条 JSON 路径）。
 * @param {any} body
 */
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

/**
 * 询问登录 host（多端点回退；全失败降级到默认 host，源里同样不报错）。
 *
 * ⚠ 预算管的是**总时长**，不是每个端点。authorize() 有 1.5 秒的观察窗，
 *   三个端点各给 1.2 秒会让最坏情况到 3.6 秒 —— 那会让形状检查判成「authorize 没及时返回」。
 * @param {string} variant
 * @param {string} loginTraceId
 * @param {number} budgetMs 总预算
 */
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
      /* 换下一个 / 或用默认 host */
    }
  }
  return ensureHttps(variant === "intl" ? INTL.oauthHost : CN.defaultHost)
}

/**
 * 起回环监听：`/start` 是给浏览器打开的入口（302 到真正的登录页），`/authorize` 是回调。
 *
 * 为什么要 `/start`：登录页的 host 是**服务端**（GetLoginGuidance）给的，而
 * `authorize()` 不许等网络。做法是 authorize 里只起监听（本地，~1ms）并把
 * guidance 丢到后台跑；浏览器打开 `/start` 时才 `await` 那个后台结果并 302。
 * 用户看到的仍然是「点一下 → 厂商登录页」，但插件侧 authorize 是立即返回的。
 *
 * @param {{ variant: string, startUrl?: () => Promise<string>, expectedPath?: string }} opts
 */
export async function openCallbackListener(opts) {
  const expectedPath = opts.expectedPath ?? "/authorize"
  /** @type {(value: any) => void} */
  let resolve
  /** @type {(reason: any) => void} */
  let reject
  const done = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1")

    // 入口页：把后台拿到的登录页地址 302 出去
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
  // 一个「等回调」的监听不该把进程钉住（宿主进程本来就长活；测试里更是直接挂死）。
  // unref 之后 close() 仍然有效，只是不再单独维持事件循环。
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

/** userInfo 可能是原始 JSON、JSON 字符串或 base64(JSON)；坏输入只丢弃身份回声。 */
function parseUserInfoParam(raw) {
  const input = String(raw ?? "")
  if (!input) return null
  const candidates = [input]
  try {
    const decoded = decodeURIComponent(input)
    if (decoded !== input) candidates.push(decoded)
  } catch {
    // URLSearchParams 已解码过一层；残留的非法 % 不应击毁回环请求。
  }
  for (const candidate of candidates) {
    const texts = [candidate]
    try {
      texts.push(Buffer.from(candidate, "base64").toString("utf8"))
    } catch {
      // 不是 base64 也没关系，下一条候选/原文仍可读。
    }
    for (const text of texts) {
      try {
        let value = JSON.parse(text)
        if (typeof value === "string") value = JSON.parse(value)
        if (value && typeof value === "object" && !Array.isArray(value)) return value
      } catch {
        // 尝试下一种表示。
      }
    }
  }
  return null
}

/** HTML 转义（落地页里只放错误文案）。 */
function htmlEscape(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
}

/**
 * 换 token（多源回退，源里 CN/Intl 各有候选表）。
 * @param {string[]} urls
 * @param {any} body
 * @param {string} ua
 */
export async function exchangeToken(urls, body, ua) {
  /** @type {string[]} */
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
      // 业务性拒绝（带 Volcengine ResponseMetadata.Error.Code）与源无关，立即短路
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

/** 换 token 响应的字段名有多套（源里 parseExchangeTokenResponse 逐条兜）。 */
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

/** 秒级 / 毫秒级 / 相对秒三种口径统一成 epoch 毫秒。 */
export function normalizeExpiry(expireAt, expireIn) {
  const abs = Number(expireAt) || 0
  if (abs > 1e12) return abs
  if (abs > 1e9) return abs * 1000
  const rel = Number(expireIn) || 0
  if (rel > 0) return Date.now() + rel * 1000
  if (abs > 0) return Date.now() + abs * 1000
  return 0
}

/**
 * 取账号信息（uid/nickname）。
 * @param {any} authLike { access, variant }
 */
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
      /* 换下一个 */
    }
  }
  return { uid: "", nickname: "", enterpriseId: "" }
}

/** 用户信息响应形状：Result.{UID,Nickname,EnterpriseID} 或扁平。 */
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

/**
 * 拼登录 URL（authorize 用）。
 * @param {{ variant: string, callbackUrl: string, device: any, traceId: string, challenge: string, loginHost: string }} p
 */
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

/** ExchangeToken 的候选 URL（源里 CN/Intl 各一张表）。 */
export function exchangeUrlsFor(variant, loginHost) {
  /** @type {string[]} */
  const urls = variant === "intl"
    ? INTL.accountOrigins.map((o) => `${o}/trae/api/v3/oauth/ExchangeToken`)
    : [
        "https://api.trae.cn/trae/api/v3/oauth/ExchangeToken",
        "https://api.trae.com.cn/trae/api/v3/oauth/ExchangeToken",
      ]
  // 官方 account origins 之后，才追加 callback loginHost 派生候选（含 www.→api.）。
  const host = ensureHttps(loginHost)
  if (host) {
    const bare = host.replace(/^https?:\/\//, "")
    urls.push(`${host}/trae/api/v3/oauth/ExchangeToken`)
    if (bare.startsWith("www.")) urls.push(`https://api.${bare.slice(4)}/trae/api/v3/oauth/ExchangeToken`)
  }
  if (variant !== "intl") urls.push("https://www.trae.cn/trae/api/v3/oauth/ExchangeToken")
  return [...new Set(urls)]
}

/** DeviceInfo（ExchangeToken body 里的那一段）。 */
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
    DeviceBrand: "Microsoft", // deviceBrandForContext("windows")；DeviceModel 才保留 83DG
    DeviceCPU: "",
    OSInfo: "windows",
    OSVersion: CN.osVersion,
  }
}

/** 一把私钥能不能被 Node 解析（自检用；坏 PEM 会让上游 401）。 */
export function keyPairUsable(device) {
  try {
    const priv = createPrivateKey(device.devicePrivateKey)
    const pub = createPublicKey(priv)
    return pub.export({ type: "spki", format: "pem" }).toString().trim().length > 0
  } catch {
    return false
  }
}

/**
 * 一个登录按钮：PKCE + 回环监听 → 落地页；callback 里等回调并换 token。
 *
 * `authorize()` 只等**本地 bind**（~1ms）：guidance 丢后台，浏览器打开的
 * `/start` 才会 await 它并 302 到厂商登录页 —— 这样「点一下立刻出登录流程」
 * 与「authorize 不等网络」两条同时成立。
 * @param {{ variant: string, label: string, instructions: string }} p
 */
function methodFor(p) {
  return {
    type: "oauth",
    label: p.label,
    async authorize() {
      const traceId = newLoginTraceId()
      const { verifier, challenge } = pkcePair()
      const device = newDeviceIdentity(p.variant)
      // 后台跑，不 await（失败会降级到默认 host，源里同样降级）
      const guidance = requestLoginGuidance(p.variant, traceId, 15_000)
      /** @type {string} */
      let loginHost = ""

      /** @type {any} */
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

/**
 * 登录成功后的账号对象。
 * @param {any} got
 */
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

/**
 * `auth.methods`：三条谱系各一个按钮。
 *
 * 源的 login_variant 是一个配置项，magpie 的登录方式是按钮，所以拆成三个方法。
 */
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