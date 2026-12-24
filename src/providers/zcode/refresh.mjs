import { signInExpired } from "../../core/errors.mjs"
import { KEYRES_BIGMODEL_BASE, KEYRES_ZAI_BASE, PROVIDER_BIGMODEL } from "./context.mjs"
import { requestProjectToken } from "./login.mjs"

export function refreshHook() {
  return async (authOrGetter) => {
    const auth = typeof authOrGetter === "function" ? await authOrGetter() : authOrGetter

    if (!auth?.access) throw signInExpired("ZCode 未登录，请重新登录")

    const meta = auth?.metadata ?? {}
    if (meta.credentialMode !== "project-token") {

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
