// 续期：`ExchangeToken` 的 refresh-token 分支。
//
// body 是 `{ClientID, RefreshToken, ClientSecret:"-", UserID:""}`（换 token 与续期
// 是同一个端点，靠 body 字段区分）；响应里认 Token / AccessToken / RefreshToken /
// TokenExpireAt（秒、毫秒、相对秒三种口径都有，normalizeExpiry 统一）。
//
// ⚠ 合并语义：只返回新字段会把 metadata 里的 deviceId/machineId/variant 冲掉，
//   而设备身份一旦丢了，后续聊天与签到都会 401（源里 v0.12.72 issue #29 就是这个坑）。
// ⚠ 串行：同一账号并发续期会让先拿到的新 token 被后一次打掉。

import { createRefreshLock } from "../../core/refresh-lock.mjs"
import { signInExpired } from "../../core/errors.mjs"
import { CN, INTL, clientIdFor, variantOf } from "./context.mjs"
import { exchangeToken, normalizeExpiry, parseExchangeTokens } from "./login.mjs"
import { ensureHttps } from "./login.mjs"
import { truncate } from "./util.mjs"
import { oauthHeaders } from "./headers.mjs"

const lock = createRefreshLock()

/** 续期候选源：账号自己的 apiHost → 平台默认源（源里 exchangeHosts 的顺序）。 */
function refreshUrls(variant, apiHost) {
  /** @type {string[]} */
  const urls = []
  if (variant === "intl") {
    // Intl RefreshToken 走 /cloudide（/trae 是 auth-code 登录交换的另一条路径）。
    // 顺序同 intlupstream/fallback.go：账号 apiHost → OAuthHost → 备用源。
    const path = "/cloudide/api/v3/trae/oauth/ExchangeToken"
    if (apiHost) urls.push(`${ensureHttps(apiHost)}${path}`)
    for (const origin of [INTL.oauthHost, "https://grow-normal.trae.ai", "https://growsg-normal.trae.ai", "https://api.trae.ai"]) {
      urls.push(`${origin}${path}`)
    }
  } else {
    if (apiHost) urls.push(`${ensureHttps(apiHost)}/cloudide/api/v3/trae/oauth/ExchangeToken`)
    urls.push(`https://api.trae.cn/cloudide/api/v3/trae/oauth/ExchangeToken`)
    urls.push(`${CN.oauthHost}/cloudide/api/v3/trae/oauth/ExchangeToken`)
    urls.push(`https://api.trae.cn/trae/api/v3/oauth/ExchangeToken`)
  }
  return [...new Set(urls)]
}

/**
 * @param {any} auth 账号对象（不是 getter）
 */
export function refreshHook() {
  return async (auth) => {
    const meta = auth?.metadata ?? {}
    const refreshToken = String(auth?.refresh ?? "").trim()
    // 没有 refresh token 就明确不续期（返回 undefined = 宿主原样保留）
    if (!refreshToken) return undefined

    const variant = variantOf(auth)
    const key = String(meta.uid ?? auth?.uid ?? auth?.accountId ?? "")

    return lock.run(key, async () => {
      const body = {
        ClientID: clientIdFor(variant),
        RefreshToken: refreshToken,
        ClientSecret: "-",
        UserID: "",
      }
      const urls = refreshUrls(variant, meta.apiHost)
      /** @type {any} */
      let tokens
      try {
        tokens = await exchangeToken(urls, body, variant === "intl" ? "Trae/3.5.66" : `Trae/${CN.ideVersion}`)
      } catch (err) {
        const message = String(err?.message ?? err)
        // 4xx 业务拒绝 = refresh token 真的不能用了；传输层失败只是网络问题
        if (/HTTP 4\d\d/.test(message) && !/HTTP 429/.test(message)) {
          throw signInExpired(`Trae 续期被拒绝（refresh token 已失效）：${truncate(message, 200)}`)
        }
        throw new Error(`Trae 续期失败：${truncate(message, 200)}`)
      }

      const access = tokens.accessToken
      if (!access) throw new Error("Trae 续期响应里没有 token")

      const expires = normalizeExpiry(tokens.expiresAt, 0)
      return {
        access,
        refresh: tokens.refreshToken || refreshToken,
        expires: expires || Number(auth?.expires ?? 0),
        metadata: { ...meta },
      }
    })
  }
}

/** 供测试引用。 */
export const _internal = { refreshUrls, parseExchangeTokens, oauthHeaders }