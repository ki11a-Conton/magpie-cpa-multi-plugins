import { req, sleep } from "../../core/http.mjs"
import { resolveAccount } from "../../core/account-name.mjs"
import {
  CODING_PLAN_KEY_NAME,
  DEFAULT_ORG_MARKER,
  DEFAULT_PROJ_MARKER,
  KEYRES_BIGMODEL_BASE,
  KEYRES_ZAI_BASE,
  PATH_OAUTH_CLI_INIT,
  PATH_OAUTH_CLI_POLL,
  PLAN_CODING,
  PROVIDER_BIGMODEL,
  PROVIDER_ZAI,
  ZCODE_API,
  normalizePlan,
} from "./context.mjs"
import { identityConfig, llmIdentityHeaders } from "./identity.mjs"

const LANDING = "https://zcode.z.ai"

const LOGIN_TTL_MS = 5 * 60_000

function apiHeaders(extra = {}) {
  return { accept: "application/json", ...identityConfigHeaders(), ...extra }
}

function isTransientNetworkError(err) {
  const s = `${err?.code ?? ""} ${err?.message ?? err}`.toLowerCase()
  return /eproto|econnreset|etimedout|econnrefused|eai_again|enotfound|econnaborted|socket connection was closed|tls handshake|fetch failed|timed out/.test(
    s,
  )
}

async function reqRetry(url, opts, tries = 3) {
  let last
  for (let i = 0; i < tries; i++) {
    try {
      return await req(url, opts)
    } catch (err) {
      last = err
      if (!isTransientNetworkError(err) || i === tries - 1) throw err
      await sleep(300 * (i + 1))
    }
  }
  throw last
}

function identityConfigHeaders() {

  return llmIdentityHeaders(identityConfig())
}

function unwrapEnvelope(res, what) {
  const json = res.json
  if (!json || typeof json !== "object") {
    if (!res.ok) throw new Error(`${what}：HTTP ${res.status} ${String(res.text ?? "").slice(0, 200)}`)
    return undefined
  }

  const rawCode = json.code ?? json.status
  const okCode =
    rawCode === undefined || rawCode === null || rawCode === "" || String(rawCode) === "0" || String(rawCode) === "200"
  if (!res.ok || !okCode) {
    const err = new Error(`${what}：HTTP ${res.status} code=${rawCode ?? "-"} msg=${json.msg ?? json.message ?? ""}`)
    err.status = Number(res.status) || 0
    const n = Number(rawCode)
    if (Number.isFinite(n) && n > 0) err.code = n
    throw err
  }
  return json.data ?? json
}

async function initCliLogin(provider) {
  const pollToken = Array.from(globalThis.crypto.getRandomValues(new Uint8Array(32)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("")
  const res = await req(`${ZCODE_API}${PATH_OAUTH_CLI_INIT}`, {
    method: "POST",
    headers: apiHeaders({ authorization: `Bearer ${pollToken}`, "content-type": "application/json" }),
    body: JSON.stringify({ provider }),

    timeoutMs: 5_000,
  })
  const data = unwrapEnvelope(res, "登录初始化")
  if (!data?.flow_id || !data?.authorize_url) throw new Error("登录初始化：响应缺少 flow_id / authorize_url")
  return {
    flowId: String(data.flow_id),
    pollToken: String(data.poll_token || pollToken),
    authorizeUrl: String(data.authorize_url),
    pollIntervalSec: Number(data.poll_interval_sec ?? 0) || 2,
  }
}

async function pollCliLogin(flowId, pollToken) {
  let res
  try {
    res = await req(`${ZCODE_API}${PATH_OAUTH_CLI_POLL}${encodeURIComponent(flowId)}`, {
      headers: apiHeaders({ authorization: `Bearer ${pollToken}` }),
      timeoutMs: 15_000,
    })
  } catch {
    return { ready: false }
  }
  if (!res.ok) {
    const body = String(res.text ?? "")

    if (res.status >= 500 || res.status === 408 || res.status === 429) return { ready: false }
    if (body.includes("invalid_flow") || body.includes("3004")) {
      throw new Error("授权流程已失效（服务端有效期约 5 分钟）。请从 magpie 重新发起登录，并一次性完成登录与授权。")
    }
    throw new Error(`登录轮询失败：HTTP ${res.status} ${body.slice(0, 200)}`)
  }
  if (!res.json || typeof res.json !== "object") return { ready: false }
  const data = res.json?.data ?? res.json
  const code = res.json?.code
  if (code !== undefined && String(code) !== "0" && String(code) !== "200") {
    throw new Error(`登录轮询失败：code=${code} msg=${res.json?.msg ?? ""}`)
  }
  const status = String(data?.status ?? "").toLowerCase()
  if (status === "ready" || status === "success") return { ready: true, data }
  if (status === "pending") return { ready: false }
  if (status === "failed") throw new Error("授权失败，请重新登录")
  throw new Error(`登录轮询返回未知状态：${JSON.stringify(status)}`)
}

function accessTokenFromPoll(data, provider) {
  const direct = provider === PROVIDER_BIGMODEL ? data?.bigmodel?.access_token : data?.zai?.access_token
  return String(direct ?? "").trim()
}

async function zaiLoginToken(oauthToken) {
  const res = await reqRetry(`${KEYRES_ZAI_BASE}/api/auth/z/login`, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({ token: oauthToken }),
    timeoutMs: 20_000,
  })
  const data = unwrapEnvelope(res, "zai login")
  const token = String(
    data?.token ??
      data?.access_token ??
      data?.accessToken ??
      data?.data?.token ??
      data?.data?.access_token ??
      data?.data?.accessToken ??
      "",
  ).trim()
  if (!token) throw new Error("zai login：响应里没有 token")
  return token
}

function pickOrgProject(info) {
  const orgs = Array.isArray(info?.organizations) && info.organizations.length ? info.organizations : info?.orgs
  if (!Array.isArray(orgs) || orgs.length === 0) throw new Error("customerInfo：没有任何机构")
  const orgId = (o) => String(o?.organizationId ?? o?.id ?? o?.orgId ?? "").trim()
  const orgName = (o) => String(o?.organizationName ?? o?.name ?? "")
  let org = orgs[0]
  for (const o of orgs) if (orgName(o).includes(DEFAULT_ORG_MARKER)) org = o
  const id = orgId(org)
  if (!id) throw new Error("customerInfo：默认机构没有 id")

  const projects = Array.isArray(org?.projects) ? org.projects : []
  if (projects.length === 0) throw new Error("customerInfo：默认机构下没有项目")
  const projId = (p) => String(p?.projectId ?? p?.id ?? "").trim()
  const projName = (p) => String(p?.projectName ?? p?.name ?? "")
  let proj = projects[0]
  for (const p of projects) if (projName(p).includes(DEFAULT_PROJ_MARKER)) proj = p
  const pid = projId(proj)
  if (!pid) throw new Error("customerInfo：默认项目没有 id")
  return { orgId: id, projId: pid }
}

function apiKeysUrl(base, loc) {
  return `${base}/api/biz/v1/organization/${encodeURIComponent(loc.orgId)}/projects/${encodeURIComponent(loc.projId)}/api_keys`
}

async function findOrCreateApiKey(base, authorization, loc) {
  const listUrl = apiKeysUrl(base, loc)
  try {
    const res = await reqRetry(listUrl, { headers: { accept: "application/json", authorization }, timeoutMs: 20_000 })
    if (res.ok) {
      const keys = Array.isArray(res.json) ? res.json : (res.json?.data ?? [])
      if (Array.isArray(keys)) {
        for (const k of keys) {
          if (String(k?.name ?? "") === CODING_PLAN_KEY_NAME && String(k?.apiKey ?? "").trim()) {
            return String(k.apiKey).trim()
          }
        }
      }
    }
  } catch {

  }

  const res = await reqRetry(listUrl, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json", authorization },
    body: JSON.stringify({ name: CODING_PLAN_KEY_NAME }),
    timeoutMs: 20_000,
  })
  const created = unwrapEnvelope(res, "创建 API Key")
  const apiKey = String(created?.apiKey ?? "").trim()
  if (!apiKey) throw new Error("创建 API Key：响应里没有 apiKey")
  return apiKey
}

async function copyApiKeySecret(base, authorization, loc, apiKey) {
  const res = await reqRetry(`${apiKeysUrl(base, loc)}/copy/${encodeURIComponent(apiKey)}`, {
    headers: { accept: "application/json", authorization },
    timeoutMs: 20_000,
  })
  if (!res.ok) {
    return {
      secret: "",
      error: Object.assign(new Error(`HTTP ${res.status} ${String(res.text ?? "").slice(0, 160)}`), { status: res.status }),
    }
  }
  const data = unwrapEnvelope(res, "复制 API Key")
  const secret = String(data?.secretKey ?? data?.secret_key ?? "").trim()
  return { secret, error: undefined }
}

function bareToken(value) {
  return String(value ?? "").trim().replace(/^Bearer\s+/i, "")
}

export function copyUnserved(error) {
  if (!error) return false
  const status = Number(error.status ?? 0)
  const code = Number(error.code ?? 0)
  if (status === 403 || status === 404 || code === 403 || code === 404) return true
  const msg = String(error.message ?? error)
  return /HTTP\s+(403|404)\b|code=(403|404)\b|接口不存在|请求地址不允许访问/.test(msg)
}

export async function requestProjectToken({ base, token, orgId, projId, apiKeyId }) {
  const url = `${apiKeysUrl(base, { orgId, projId })}/${encodeURIComponent(apiKeyId)}/access_tokens`
  const res = await reqRetry(url, {
    method: "POST",
    headers: apiHeaders({
      authorization: `Bearer ${bareToken(token)}`,
      "content-type": "application/json",
    }),
    body: JSON.stringify({ clientType: "zcode", clientVersion: identityConfig().appVersion }),
    timeoutMs: 20_000,
  })
  const data = unwrapEnvelope(res, "获取项目访问令牌")
  if (data?.enable === false) throw Object.assign(new Error("项目访问令牌已被关闭"), { status: 200 })
  const accessToken = String(data?.accessToken ?? data?.access_token ?? "").trim()
  const now = Date.now()
  const exps = []
  const at = Number(data?.expiresAt)
  if (Number.isFinite(at) && at > 0) exps.push(at > 1e12 ? at : at * 1000)
  const inn = Number(data?.expiresIn ?? data?.expires_in)
  if (Number.isFinite(inn) && inn > 0) exps.push(now + inn * 1000)
  const expires = exps.length ? Math.min(...exps) : 0
  if (!accessToken || !(expires > now)) throw new Error("项目访问令牌响应里没有可用的 accessToken/expiresAt")
  return { token: accessToken, expires }
}

export async function resolveCodingPlanCredential(oauthToken, provider) {
  const token = String(oauthToken ?? "").trim()
  if (!token) throw new Error("解析聊天凭据：OAuth token 为空")

  let base
  let authorization
  let baseToken
  if (provider === PROVIDER_BIGMODEL) {
    base = KEYRES_BIGMODEL_BASE

    authorization = token
    baseToken = token
  } else {
    const bizToken = await zaiLoginToken(token)
    base = KEYRES_ZAI_BASE
    authorization = `Bearer ${bizToken}`
    baseToken = bizToken
  }

  const res = await reqRetry(`${base}/api/biz/customer/getCustomerInfo`, {
    headers: { accept: "application/json", authorization },
    timeoutMs: 20_000,
  })
  const info = unwrapEnvelope(res, "机构信息")
  const loc = pickOrgProject(info)
  const apiKey = await findOrCreateApiKey(base, authorization, loc)
  let secret = ""
  let error
  try {
    const copied = await copyApiKeySecret(base, authorization, loc, apiKey)
    secret = copied.secret
    error = copied.error
  } catch (err) {
    error = err
  }

  if (error && copyUnserved(error)) {
    try {
      const pt = await requestProjectToken({ base, token: baseToken, ...loc, apiKeyId: apiKey })
      return {
        chatKey: pt.token,
        mode: "project-token",
        expires: pt.expires,
        metadata: { apiKeyId: apiKey, orgId: loc.orgId, projId: loc.projId, baseToken },
      }
    } catch (ptErr) {
      if (provider === PROVIDER_ZAI) {
        throw new Error(`zai api key copy 失败：${error.message}；项目访问令牌也失败：${ptErr?.message ?? ptErr}`)
      }

      return { chatKey: apiKey, mode: "api-key", expires: 0, metadata: {} }
    }
  }

  if (provider === PROVIDER_ZAI) {

    if (error) throw new Error(`zai api key copy 失败：${error.message}`)
    if (!secret) throw new Error("zai api key copy 响应里没有 secretKey")
    return { chatKey: `${apiKey}.${secret}`, mode: "api-key", expires: 0, metadata: {} }
  }

  return { chatKey: secret ? `${apiKey}.${secret}` : apiKey, mode: "api-key", expires: 0, metadata: {} }
}

export async function resolveCodingPlanKey(oauthToken, provider) {
  return (await resolveCodingPlanCredential(oauthToken, provider)).chatKey
}

function authOf({ chatKey, jwt, provider, plan, uid, credential }) {
  const { accountId } = resolveAccount({ name: "" })
  const project = credential?.mode === "project-token"
  return {
    type: "success",

    access: chatKey,

    refresh: jwt || chatKey,

    expires: project ? credential.expires : 0,
    ...(accountId ? { accountId } : {}),
    ...(uid ? { uid } : {}),
    metadata: {
      provider,
      plan,
      uid: String(uid ?? ""),
      jwt: String(jwt ?? ""),
      ...(project
        ? {
            credentialMode: "project-token",
            apiKeyId: String(credential.metadata?.apiKeyId ?? ""),
            orgId: String(credential.metadata?.orgId ?? ""),
            projId: String(credential.metadata?.projId ?? ""),
            baseToken: String(credential.metadata?.baseToken ?? ""),
            projectTokenExp: credential.expires,
          }
        : {}),
    },
  }
}

function cliSignIn(provider) {
  const which = provider === PROVIDER_BIGMODEL ? "国内 BigModel" : "国际 Z.AI"
  return {
    type: "oauth",
    label: `CLI 登录（${which}）`,
    prompt: undefined,
    async authorize() {
      let init
      try {
        init = await initCliLogin(provider)
      } catch (err) {

        return {
          url: LANDING,
          opened: false,
          instructions: `登录初始化失败（${err?.message ?? err}）。可以重试一次登录。`,
          async callback(_url, _input, signal) {
            return await runCliLogin(provider, undefined, signal)
          },
        }
      }
      return {
        url: init.authorizeUrl,
        instructions:
          "在打开的页面里完成登录并授权。授权记录发生在**服务端**（浏览器不会回调 localhost）；" +
          "页面提示打开 ZCode 桌面应用属正常现象，插件会自动轮询完成登录。",
        async callback(_url, _input, signal) {
          return await runCliLogin(provider, init, signal)
        },
      }
    },
  }
}

async function runCliLogin(provider, init, signal) {
  const started = Date.now()
  let ctx = init
  if (!ctx) ctx = await initCliLogin(provider)

  for (;;) {
    if (signal?.aborted) throw new Error("登录已取消")
    if (Date.now() - started > LOGIN_TTL_MS) throw new Error("登录超时（约 5 分钟）—— 请重新发起登录")
    const outcome = await pollCliLogin(ctx.flowId, ctx.pollToken)
    if (outcome.ready) {
      const data = outcome.data ?? {}
      const oauthToken = accessTokenFromPoll(data, provider)
      if (!oauthToken) throw new Error("登录完成但响应里没有 provider access_token")
      const jwt = String(data?.token ?? "").trim()
      const uid = String(data?.user?.user_id ?? "").trim()
      const plan = normalizePlan(jwt ? PLAN_CODING : PLAN_CODING)

      const credential = await resolveCodingPlanCredential(oauthToken, provider)
      return authOf({ chatKey: credential.chatKey, credential, jwt, provider, plan, uid })
    }
    await sleep(Math.max(1, ctx.pollIntervalSec) * 1000, signal)
  }
}

export function methods() {
  return [cliSignIn(PROVIDER_ZAI), cliSignIn(PROVIDER_BIGMODEL)]
}

export const _internals = {
  initCliLogin,
  pollCliLogin,
  unwrapEnvelope,
  pickOrgProject,
  apiKeysUrl,
  accessTokenFromPoll,
  copyUnserved,
  requestProjectToken,
  authOf,
}