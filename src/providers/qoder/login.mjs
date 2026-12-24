import { req, sleep, qs } from "../../core/http.mjs"
import { resolveAccount } from "../../core/account-name.mjs"
import {
  CLIENT_ID,
  DEFAULT_TOKEN_TTL_MS,
  LOGIN_TTL_MS,
  PATH_DEVICE_SELECT,
  PATH_DEVICE_TOKEN_POLL,
  PATH_JOB_TOKEN_EXCHANGE,
  PATH_SIGN_IN,
  PATH_USERINFO,
  REGION_CN,
  REGION_INTL,
  siteOf,
} from "./context.mjs"
import { makePkce, machineIdentityFor } from "./protocol.mjs"

const pending = new Map()

function sweep(now = Date.now()) {
  for (const [key, ctx] of pending) if (ctx.expiresAt <= now) pending.delete(key)
}

const JSON_HEADERS = { accept: "application/json", "user-agent": "QoderWork" }

function authOf({ access, refresh, expires, uid, nickname, region, userType, orgId, orgName, pat }) {
  const { accountId } = resolveAccount({ name: nickname ?? "" })
  return {
    type: "success",
    access,
    refresh,
    expires,
    ...(accountId ? { accountId } : {}),
    ...(uid ? { uid } : {}),
    metadata: {
      region,
      domain: siteOf(region).domain,
      uid: String(uid ?? ""),
      nickname: String(nickname ?? ""),
      userType: String(userType ?? ""),
      organizationId: String(orgId ?? ""),
      organizationName: String(orgName ?? ""),
      pat: String(pat ?? ""),
    },
  }
}

async function openapi(url, { method = "GET", headers = {}, body, timeoutMs = 20_000 } = {}) {
  const res = await req(url, {
    method,
    headers: { ...JSON_HEADERS, ...(body ? { "content-type": "application/json" } : {}), ...headers },
    body,
    timeoutMs,
  })
  return res
}

export async function fetchUserInfo(access, region) {
  try {
    const res = await openapi(siteOf(region).openapi + PATH_USERINFO, {
      headers: { authorization: `Bearer ${access}` },
      timeoutMs: 15_000,
    })
    if (!res.ok || !res.json) return undefined
    const j = res.json
    return {
      id: String(j.id ?? ""),
      name: String(j.name ?? ""),
      userType: String(j.user_type ?? ""),
      organizationId: String(j.organization_id ?? ""),
      organizationName: String(j.organization_name ?? ""),
    }
  } catch {
    return undefined
  }
}

export function deviceSignIn(region) {
  return {
    type: "oauth",
    label: region === REGION_INTL ? "设备码登录（国际 qoder.com）" : "设备码登录（国内 qoder.cn）",
    async authorize() {
      const { verifier, challenge } = makePkce()
      const site = siteOf(region)

      const nonce = region === REGION_INTL ? crypto.randomUUID().replaceAll("-", "") : crypto.randomUUID()
      const machineId = machineIdentityFor("").machineId
      const now = Date.now()
      const state = `qoder-${now}`
      pending.set(state, { verifier, nonce, region, expiresAt: now + LOGIN_TTL_MS })
      sweep(now)

      const inner = `${site.website}${PATH_DEVICE_SELECT}?${qs({
        challenge,
        challenge_method: "S256",
        nonce,
        machine_id: machineId,
        client_id: CLIENT_ID,
        redirect_uri: site.redirectUri,
      })}`

      const url = `${site.website}${PATH_SIGN_IN}?${qs({ biz_variant: "qoder", oauth_callback: inner })}`

      return {
        url,
        instructions:
          "在弹出的页面里登录并授权（与官方桌面客户端同源的设备授权，不需要 PAT）。\n" +
          "授权完成后浏览器可能提示「打开 Qoder 桌面应用」—— 属正常现象，插件会自动完成轮询登录。",
        async callback(_url, _input, signal) {
          return await finishDeviceLogin({ nonce, verifier, region }, signal)
        },
      }
    },
  }
}

async function finishDeviceLogin(ctx, signal) {
  const site = siteOf(ctx.region)
  const deadline = Date.now() + LOGIN_TTL_MS
  const url = `${site.openapi}${PATH_DEVICE_TOKEN_POLL}?${qs({
    nonce: ctx.nonce,
    verifier: ctx.verifier,
    challenge_method: "S256",
  })}`

  for (;;) {
    if (signal?.aborted) throw new Error("登录已取消")
    if (Date.now() > deadline) throw new Error("登录超时（10 分钟）——请重新点一次登录")

    const res = await openapi(url, { timeoutMs: 20_000 })
    if (res.status === 404 || res.status === 202) {
      await sleep(2_000, signal)
      continue
    }
    if (res.status >= 400) {
      throw new Error(`设备授权轮询失败：HTTP ${res.status} ${String(res.text ?? "").slice(0, 200)}`)
    }

    const data = res.json ?? {}
    const access = String(data.token ?? data.device_token ?? "")
    if (!access) {
      await sleep(2_000, signal)
      continue
    }

    const expires = expiryFrom(data)
    const uid = String(data.user_id ?? "")
    const info = await fetchUserInfo(access, ctx.region)

    return authOf({
      access,
      refresh: String(data.refresh_token ?? ""),
      expires,
      uid: info?.id || uid,
      nickname: info?.name ?? "",
      region: ctx.region,
      userType: info?.userType ?? "",
      orgId: info?.organizationId ?? "",
      orgName: info?.organizationName ?? "",
    })
  }
}

export function expiryFrom(data, now = Date.now()) {
  const rel = Number(data?.expires_in ?? 0)
  if (Number.isFinite(rel) && rel > 0) return now + rel
  const abs = String(data?.expires_at ?? "").trim()
  if (abs) {
    const t = Date.parse(abs)
    if (!Number.isNaN(t)) return t
  }
  return now + DEFAULT_TOKEN_TTL_MS
}

export function patSignIn(region) {
  const site = siteOf(region)
  return {
    type: "oauth",
    label: region === REGION_INTL ? "粘贴 PAT（国际 qoder.com）" : "粘贴 PAT（国内 qoder.cn）",
    prompts: [
      {
        type: "password",
        key: "pat",
        message: `在 ${site.website}/account/integrations 创建的 Personal Access Token`,
        placeholder: "pt-...",
        validate: (v) => (String(v ?? "").trim().startsWith("pt-") ? undefined : "PAT 必须以 pt- 开头"),
      },
    ],
    authorize(inputs) {
      const pat = String(inputs?.pat ?? "").trim()

      if (pat && !pat.startsWith("pt-")) throw new Error("PAT 必须以 pt- 开头")
      return {
        url: `${site.website}/account/integrations`,
        method: "auto",
        instructions: "还没有 PAT 的话，在上面的页面里创建一个（只有创建时能看到明文）。",
        async callback() {
          if (!pat) throw new Error("请填写 PAT（pt- 开头）")
          const res = await openapi(site.openapi + PATH_JOB_TOKEN_EXCHANGE, {
            method: "POST",
            body: JSON.stringify({ personal_token: pat }),
          })
          if (!res.ok) throw new Error(`PAT 兑换失败：HTTP ${res.status} ${String(res.text ?? "").slice(0, 200)}`)
          const data = res.json ?? {}
          const access = String(data.token ?? "")
          const refresh = String(data.refresh_token ?? "")
          if (!access || !refresh) throw new Error("PAT 兑换返回的 token 对不完整")
          const info = await fetchUserInfo(access, region)
          return authOf({
            access,
            refresh,
            expires: expiryFrom(data),
            uid: info?.id ?? "",
            nickname: info?.name ?? "",
            region,
            userType: info?.userType ?? "",
            orgId: info?.organizationId ?? "",
            orgName: info?.organizationName ?? "",
            pat,
          })
        },
      }
    },
  }
}

export function methods() {
  return [deviceSignIn(REGION_CN), deviceSignIn(REGION_INTL), patSignIn(REGION_CN), patSignIn(REGION_INTL)]
}
