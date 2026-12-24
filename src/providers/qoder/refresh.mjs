import { createRefreshLock } from "../../core/refresh-lock.mjs"
import { req } from "../../core/http.mjs"
import { signInExpired } from "../../core/errors.mjs"
import {
  PATH_DEVICE_TOKEN_REFRESH,
  PATH_JOB_TOKEN_EXCHANGE,
  PATH_JOB_TOKEN_REFRESH,
  DEFAULT_TOKEN_TTL_MS,
  regionOf,
  siteOf,
} from "./context.mjs"
import { expiryFrom, fetchUserInfo } from "./login.mjs"
import { invalidateCosySession } from "./session.mjs"

const lock = createRefreshLock()

function isFatal(status) {
  return status === 401 || status === 403
}

async function postJson(url, body, headers = {}) {
  const res = await req(url, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    timeoutMs: 20_000,
  })
  return res
}

export function refreshHook() {
  return async (authOrGetter, _provider) => {
    const auth = typeof authOrGetter === "function" ? await authOrGetter() : authOrGetter
    const meta = auth?.metadata ?? {}
    const refreshToken = String(auth?.refresh ?? "").trim()
    if (!refreshToken) return undefined

    const region = regionOf(auth)
    const identity = String(meta.uid ?? auth?.uid ?? auth?.access ?? "").trim() || "qoder-anon"
    const key = `${region}|${identity}`
    const site = siteOf(region)

    return lock.run(key, async () => {

      let next

      if (refreshToken.startsWith("drt-")) {

        const res = await postJson(site.openapi + PATH_DEVICE_TOKEN_REFRESH, { refresh_token: refreshToken })
        if (!res.ok) {
          if (isFatal(res.status)) {
            throw signInExpired("Qoder 设备授权已失效，请重新登录")
          }
          throw new Error(`设备续期失败：HTTP ${res.status} ${String(res.text ?? "").slice(0, 200)}`)
        }
        const data = res.json ?? {}
        const access = String(data.token ?? data.device_token ?? "")
        const rotatedRefresh = String(data.refresh_token ?? "")

        if (!access || !rotatedRefresh) throw new Error("设备续期返回的 token 对不完整（需要 token 与 refresh_token）")
        next = {
          access,
          refresh: rotatedRefresh,
          expires: expiryFrom(data),
        }
      } else {

        let res = await postJson(site.openapi + PATH_JOB_TOKEN_REFRESH, { refresh_token: refreshToken })
        let data = res.ok ? (res.json ?? {}) : undefined
        let access = String(data?.token ?? "")

        if (!res.ok || !access) {
          const pat = String(meta.pat ?? "").trim()
          if (!pat) {
            if (!res.ok && isFatal(res.status)) throw signInExpired("Qoder 登录已失效，请重新登录或重新粘贴 PAT")
            if (!res.ok) throw new Error(`续期失败：HTTP ${res.status} ${String(res.text ?? "").slice(0, 200)}`)
            throw new Error("续期返回里没有 token")
          }
          res = await postJson(site.openapi + PATH_JOB_TOKEN_EXCHANGE, { personal_token: pat })
          if (!res.ok) {
            if (isFatal(res.status)) throw signInExpired("Qoder PAT 已失效，请重新粘贴")
            throw new Error(`PAT 重换失败：HTTP ${res.status} ${String(res.text ?? "").slice(0, 200)}`)
          }
          data = res.json ?? {}
          access = String(data?.token ?? "")
        }

        if (!access) throw new Error("续期返回里没有 token")
        next = {
          access,
          refresh: String(data?.refresh_token ?? "") || refreshToken,
          expires: expiryFrom(data),
        }
      }

      let info = meta
      try {
        const ui = await fetchUserInfo(next.access, region)
        if (ui) {
          info = {
            ...meta,
            uid: ui.id || meta.uid,
            nickname: ui.name || meta.nickname,
            userType: ui.userType || meta.userType,
            organizationId: ui.organizationId || meta.organizationId,
            organizationName: ui.organizationName || meta.organizationName,
          }
        }
      } catch {

      }

      invalidateCosySession(auth)

      return {
        access: next.access,
        refresh: next.refresh,
        expires: next.expires || Date.now() + DEFAULT_TOKEN_TTL_MS,
        metadata: { ...info },
      }
    })
  }
}
