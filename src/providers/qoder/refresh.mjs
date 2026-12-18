// 续期 —— 两套凭据家族，按 **token 前缀** 分流。
//
// 移植自 upstream/cpa-multi-plugins/plugins/qoder/oauth.go handleRefreshAuth。
//
// 源里那条注释值得原样保留，因为它记录的是一次真实事故：
//   以前按「有没有 PAT」分流，结果一个 OAuth 账号只要手里同时有 PAT，就会被
//   强行拿去走 jobToken 端点 → drt- 被拒 → PAT 兜底**把 OAuth 凭据覆盖成
//   jobToken 对**，OAuth 会话被就地毁掉。所以现在只认前缀：
//     · refresh 以 drt- 开头 → 只走 /deviceToken/refresh（OAuth 家族）
//     · 否则（jrt- 或裸 PAT）→ jobToken/refresh，失败再拿 PAT 重换
//
// ⚠ 一次性 refresh_token 必须串行：并发两次会让后到的那份把先到的打掉。
// ⚠ 返回是**合并**语义：access/refresh/expires 一起给，metadata 也要带回去
//   （只给 access 会把 metadata 里的 uid/region 抹掉，COSY 身份立刻变空）。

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

/** 上游业务侧认定的「凭据真的不能用了」状态。 */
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

/**
 * @param {any} authOrGetter magpie 传的是账号对象；兼容函数形态
 * @param {any} [_provider]
 * @returns {Promise<Record<string, unknown> | undefined>}
 */
export function refreshHook() {
  return async (authOrGetter, _provider) => {
    const auth = typeof authOrGetter === "function" ? await authOrGetter() : authOrGetter
    const meta = auth?.metadata ?? {}
    const refreshToken = String(auth?.refresh ?? "").trim()
    if (!refreshToken) return undefined

    // 键 = 区域 + 账号身份：CN/Intl 是两套独立账号体系，同 uid 也不能回放彼此的新 token。
    const region = regionOf(auth)
    const identity = String(meta.uid ?? auth?.uid ?? auth?.access ?? "").trim() || "qoder-anon"
    const key = `${region}|${identity}`
    const site = siteOf(region)

    return lock.run(key, async () => {
      /** @type {{ access: string, refresh: string, expires: number, userType?: string }} */
      let next

      if (refreshToken.startsWith("drt-")) {
        // ① OAuth 设备家族：只认 deviceToken/refresh（拿 drt- 去 jobToken 必被拒）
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
        // drt- 是一次性轮换凭据；Go refreshDeviceToken 明确要求完整 token 对。
        // 缺新 refresh_token 时保留旧值只会把已花费的凭据写回去，下次必然再失败。
        if (!access || !rotatedRefresh) throw new Error("设备续期返回的 token 对不完整（需要 token 与 refresh_token）")
        next = {
          access,
          refresh: rotatedRefresh,
          expires: expiryFrom(data),
        }
      } else {
        // ② jobToken 家族：先 jrt- 续，失败再拿 PAT 重换（48h 后 jrt- 会过期）
        let res = await postJson(site.openapi + PATH_JOB_TOKEN_REFRESH, { refresh_token: refreshToken })
        let data = res.ok ? (res.json ?? {}) : undefined
        let access = String(data?.token ?? "")

        // HTTP 非 2xx 与 200 空/畸形响应都代表这次 jrt- 续期没有产出 token；
        // Go 两条路径都会进入 PAT 重换，而不是只对非 2xx 兜底。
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

      // 身份可能在续期期间补齐（老账号 upgrade 后第一次续期就能拿到昵称）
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
        /* 昵称拿不到不影响续期 */
      }

      // `info` 里嵌着旧 token，必须重建会话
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

export const _internals = { lock }