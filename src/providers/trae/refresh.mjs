import { createRefreshLock } from "../../core/refresh-lock.mjs"
import { signInExpired } from "../../core/errors.mjs"
import { CN, INTL, clientIdFor, variantOf } from "./context.mjs"
import { exchangeToken, normalizeExpiry, parseExchangeTokens } from "./login.mjs"
import { ensureHttps } from "./login.mjs"
import { truncate } from "./util.mjs"
import { oauthHeaders } from "./headers.mjs"

const lock = createRefreshLock()

function refreshUrls(variant, apiHost) {

  const urls = []
  if (variant === "intl") {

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

export function refreshHook() {
  return async (auth) => {
    const meta = auth?.metadata ?? {}
    const refreshToken = String(auth?.refresh ?? "").trim()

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

      let tokens
      try {
        tokens = await exchangeToken(urls, body, variant === "intl" ? "Trae/3.5.66" : `Trae/${CN.ideVersion}`)
      } catch (err) {
        const message = String(err?.message ?? err)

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

export const _internal = { refreshUrls, parseExchangeTokens, oauthHeaders }