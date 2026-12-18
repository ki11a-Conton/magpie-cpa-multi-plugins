// 续期：`POST {base}/v2/plugin/auth/token/refresh`。
//
// 凭证放在 **X-Refresh-Token 头**里（不是 body），body 是空的（keepalive.go:72-101）：
//   X-Refresh-Token: <refresh>
//   X-Auth-Refresh-Source: workbuddy
//   Authorization / X-User-Id / X-Domain **不带** —— 只有这个端点认 refresh token
//
// ⚠ 合并语义（HOOKS §五）：返回值会 merge 进旧账号，只给新字段会把 metadata 冲掉。
// ⚠ 串行（HOOKS 坑 7）：一次性 refresh_token 被并发用两次 = 随机掉登录。

import { createRefreshLock } from "../../core/refresh-lock.mjs"
import { signInExpired } from "../../core/errors.mjs"
import { baseFor, platformOf, regionOf } from "./context.mjs"
import { loginHeaders } from "./headers.mjs"
import { truncate } from "./util.mjs"

const lock = createRefreshLock()

/**
 * @param {any} auth 账号对象（不是 getter）
 * @returns {Promise<Record<string, any> | undefined>}
 */
export function refreshHook() {
  return async (auth) => {
    const meta = auth?.metadata ?? {}
    const token = String(auth?.refresh ?? "").trim()
    // 没有 refresh token 就明确「不续期」—— 返回 undefined，宿主原样保留
    if (!token) return undefined

    const key = String(meta.uid ?? auth?.uid ?? auth?.accountId ?? auth?.access ?? "")
    return lock.run(key, async () => {
      const region = regionOf(auth)
      const base = baseFor(region)
      /** @type {Record<string,string>} */
      const headers = {
        ...loginHeaders(region),
        "x-refresh-token": token,
        "x-auth-refresh-source": "workbuddy",
      }
      // IDE 血统的账号续期也要带 IDE 头（keepalive.go:79 applyPlatformHeaders）
      if (platformOf(auth) === "ide") {
        Object.assign(headers, {
          "x-ide-type": "CodeBuddyIDE",
          "x-ide-name": "CodeBuddyIDE",
          "x-ide-version": "4.9.7",
          "x-product-version": "4.9.7",
        })
      }
      if (meta.enterpriseId) headers["x-enterprise-id"] = String(meta.enterpriseId)

      /** @type {Response} */
      let res
      try {
        res = await fetch(`${base}/v2/plugin/auth/token/refresh`, {
          method: "POST",
          headers,
          signal: AbortSignal.timeout(30_000),
        })
      } catch (err) {
        // 传输层：网络问题，不标账号
        throw new Error(`续期请求发不出去：${err?.message ?? err}`)
      }

      const text = await res.text()

      if (res.status === 401 || res.status === 403) {
        // refresh token 被上游拒绝 = 真的登不进去了（保持登录会无限 401）
        throw signInExpired(`CodeBuddy 续期被拒绝（HTTP ${res.status}）：${truncate(text, 160)}`)
      }
      if (res.status === 400 || res.status === 404 || res.status === 422) {
        // 业务码拒绝（如 12153 Offline user session not found）同样是登录失效
        const code = businessCode(text)
        if (code) throw signInExpired(`CodeBuddy 续期被拒绝（code=${code}）：${truncate(text, 160)}`)
      }
      if (!res.ok) {
        throw new Error(`续期失败（HTTP ${res.status}）：${truncate(text, 160)}`)
      }

      /** @type {any} */
      let json
      try {
        json = JSON.parse(text)
      } catch {
        throw new Error(`续期接口返回的不是 JSON（${res.status}）：${truncate(text, 160)}`)
      }
      if (Number(json?.code ?? 0) !== 0) {
        throw signInExpired(`CodeBuddy 续期失败（code=${json?.code}）：${truncate(json?.msg ?? text, 160)}`)
      }

      const data = json?.data ?? json
      const access = String(data?.accessToken ?? data?.access_token ?? "").trim()
      if (!access) throw new Error(`续期响应里没有 accessToken：${truncate(text, 160)}`)

      const nextRefresh = String(data?.refreshToken ?? data?.refresh_token ?? "").trim() || token
      const expiresIn = Number(data?.expiresIn ?? data?.expires_in ?? 0)
      const expires = Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : Number(auth?.expires ?? 0)
      const domain = String(data?.domain ?? "").trim() || String(meta.domain ?? "")

      // 合并语义：把 metadata 一起回传，别让宿主用局部对象覆盖掉 uid/region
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