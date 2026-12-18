// 续期 —— 普通 API Key 不需要续期；项目访问令牌（z.ai CLI 4.0+）需要。
//
//   · plan JWT（账务平面用）**没有 exp 字段**，永不刷新（8 天前的 JWT 仍可查账）
//   · 老路径的聊天凭据 `{apiKeyId}.{apiKeySecret}` 是 KeyResolver 铸出来的**永久** API Key
//   · 新路径（copy 端点 403/404）拿的是**项目访问令牌**（access_tokens），它会过期；
//     这里在宿主调用 refresh 时用保存的 biz/OAuth token 重新申请一个。
//
// 唯一会「失效」的信号是网关 401 / biz 3012，那表示需要**重新登录**，
// 不是「拿 refresh_token 换一个新的」—— 上游没有这样的端点。
// 所以非 project-token 账号仍返回 undefined：magpie 读作「保持原样」。

import { signInExpired } from "../../core/errors.mjs"
import { KEYRES_BIGMODEL_BASE, KEYRES_ZAI_BASE, PROVIDER_BIGMODEL } from "./context.mjs"
import { requestProjectToken } from "./login.mjs"

/**
 * @param {any} authOrGetter
 * @returns {Promise<undefined | Record<string, any>>}
 */
export function refreshHook() {
  return async (authOrGetter) => {
    const auth = typeof authOrGetter === "function" ? await authOrGetter() : authOrGetter
    // 一个已经明确没有凭据的账号：标记它，别让宿主无限重试
    if (!auth?.access) throw signInExpired("ZCode 未登录，请重新登录")

    const meta = auth?.metadata ?? {}
    if (meta.credentialMode !== "project-token") {
      // 有永久凭据 → 什么都不改（plan JWT 与永久 API Key 都不会过期）
      return undefined
    }

    const provider = String(meta.provider ?? "")
    const base = provider === PROVIDER_BIGMODEL ? KEYRES_BIGMODEL_BASE : KEYRES_ZAI_BASE
    const baseToken = String(meta.baseToken ?? "").trim()
    const orgId = String(meta.orgId ?? "").trim()
    const projId = String(meta.projId ?? "").trim()
    const apiKeyId = String(meta.apiKeyId ?? "").trim()
    if (!baseToken || !orgId || !projId || !apiKeyId) {
      throw signInExpired("项目访问令牌缺少续期信息，请重新登录")
    }

    try {
      const pt = await requestProjectToken({ base, token: baseToken, orgId, projId, apiKeyId })
      return {
        access: pt.token,
        expires: pt.expires,
        metadata: { ...meta, projectTokenExp: pt.expires },
      }
    } catch (err) {
      const status = Number(err?.status ?? 0)
      const code = Number(err?.code ?? 0)
      const msg = String(err?.message ?? err)
      if (status === 401 || status === 403 || code === 401 || code === 403 || code === 404 || /接口不存在|HTTP 404/.test(msg)) {
        throw signInExpired(`ZCode 项目访问令牌续期被拒：${msg}`)
      }
      throw err
    }
  }
}
