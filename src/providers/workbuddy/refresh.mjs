import { createRefreshLock } from "../../core/refresh-lock.mjs"
import { signInExpired } from "../../core/errors.mjs"
import { baseFor, platformOf, regionOf } from "./context.mjs"
import { loginHeaders } from "./headers.mjs"
import { turingEnforced, turingExpected, withTuringDeviceToken } from "./turing.mjs"
import { truncate } from "./util.mjs"

const lock = createRefreshLock()

export function refreshGone(status, text) {
  const s = String(text ?? "")
  if (/invalid_grant/i.test(s)) return true
  return (businessCode(s) === 12153 || Number(status) === 401) && /revoked/i.test(s)
}

export function refreshHook() {
  return async (auth) => {
    const meta = auth?.metadata ?? {}
    const token = String(auth?.refresh ?? "").trim()

    if (!token) return undefined

    const key = String(meta.uid ?? auth?.uid ?? auth?.accountId ?? auth?.access ?? "")
    return lock.run(key, async () => {
      const region = regionOf(auth)
      const base = baseFor(region)

      const headers = {
        ...loginHeaders(region),
        "x-refresh-token": token,
        "x-auth-refresh-source": "workbuddy",
      }

      if (platformOf(auth) === "ide") {
        Object.assign(headers, {
          "x-ide-type": "CodeBuddyIDE",
          "x-ide-name": "CodeBuddyIDE",
          "x-ide-version": "4.9.7",
          "x-product-version": "4.9.7",
        })
      }
      if (meta.enterpriseId) headers["x-enterprise-id"] = String(meta.enterpriseId)

      await withTuringDeviceToken(headers, auth)
      if (!headers["x-device-token"] && turingEnforced(auth)) {
        throw new Error(
          "续期请求需要 X-Device-Token（腾讯图灵盾），但本地拿不到设备令牌——本次没有发送续期请求，账号保留、稍后重试。",
        )
      }

      const hadToken = Boolean(headers["x-device-token"])
      const turingTokenMissing = !hadToken && turingExpected(auth)

      let res
      try {
        res = await fetch(`${base}/v2/plugin/auth/token/refresh`, {
          method: "POST",
          headers,
          signal: AbortSignal.timeout(30_000),
        })
      } catch (err) {

        throw new Error(`续期请求发不出去：${err?.message ?? err}`)
      }

      const text = await res.text()

      if (res.status === 401 || res.status === 403) {
        if (!turingTokenMissing && refreshGone(res.status, text)) {
          throw signInExpired(`CodeBuddy 续期被拒绝（HTTP ${res.status}）：${truncate(text, 160)}`)
        }
        throw new Error(
          `CodeBuddy 续期被拒（HTTP ${res.status}，但没有明确撤销证据（本次续期未带设备令牌，或文本里没有 invalid_grant / revoked），不能判定登录失效，账号保留、稍后重试）：${truncate(text, 160)}`,
        )
      }
      if (res.status === 400 || res.status === 404 || res.status === 422) {

        const code = businessCode(text)
        if (code) {
          if (!turingTokenMissing && refreshGone(res.status, text)) {
            throw signInExpired(`CodeBuddy 续期被拒绝（code=${code}）：${truncate(text, 160)}`)
          }
          throw new Error(
            `CodeBuddy 续期被拒（code=${code}，但没有明确撤销证据（本次续期未带设备令牌，或文本里没有 invalid_grant / revoked），不能判定登录失效，账号保留、稍后重试）：${truncate(text, 160)}`,
          )
        }
      }
      if (!res.ok) {
        throw new Error(`续期失败（HTTP ${res.status}）：${truncate(text, 160)}`)
      }

      let json
      try {
        json = JSON.parse(text)
      } catch {
        throw new Error(`续期接口返回的不是 JSON（${res.status}）：${truncate(text, 160)}`)
      }
      if (Number(json?.code ?? 0) !== 0) {
        if (!turingTokenMissing && refreshGone(res.status, text)) {
          throw signInExpired(`CodeBuddy 续期失败（code=${json?.code}）：${truncate(json?.msg ?? text, 160)}`)
        }
        throw new Error(
          `CodeBuddy 续期失败（code=${json?.code}，但没有明确撤销证据（本次续期未带设备令牌，或文本里没有 invalid_grant / revoked），不能判定登录失效，账号保留、稍后重试）：${truncate(json?.msg ?? text, 160)}`,
        )
      }

      const data = json?.data ?? json
      const access = String(data?.accessToken ?? data?.access_token ?? "").trim()
      if (!access) throw new Error(`续期响应里没有 accessToken：${truncate(text, 160)}`)

      const nextRefresh = String(data?.refreshToken ?? data?.refresh_token ?? "").trim() || token
      const expiresIn = Number(data?.expiresIn ?? data?.expires_in ?? 0)
      const expires = Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : Number(auth?.expires ?? 0)
      const domain = String(data?.domain ?? "").trim() || String(meta.domain ?? "")

      return {
        access,
        refresh: nextRefresh,
        expires,
        metadata: { ...meta, domain },
      }
    })
  }
}

function businessCode(text) {
  try {
    const json = JSON.parse(String(text ?? ""))
    const n = Number(json?.code ?? 0)
    return Number.isFinite(n) ? n : 0
  } catch {
    return 0
  }
}