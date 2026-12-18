// 登录 —— 官方桌面客户端的设备授权流程 + PAT 粘贴。
//
// 移植自 upstream/cpa-multi-plugins/plugins/qoder/oauth.go。
//
// 两条路，都保留：
//   ① 设备码（推荐）：浏览器里登录授权，插件轮询 /deviceToken/poll。判据只有一条
//      「404/202 = 还没授权」，其余非 2xx 都是真错误。
//   ② PAT 粘贴：pt- 开头的一次性凭据，换 jt-/jrt-。老用户手里只有 PAT 时是唯一
//      可用路径，且 CN 网页端能自助创建。
//
// ⚠ authorize() 里一个网络请求都不发：URL 由 PKCE challenge + 设备身份**本地**
//   算出来。等用户、轮询、取昵称全在 callback()。在 authorize 里 await 会和
//   宿主死锁（PORT-CONTRACT §五.2）。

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

/**
 * 登录会话登记表：state → { verifier, nonce, region, expiresAt }。
 *
 * 这不是「per-account 状态」（§五.9 禁的是那种），它天然按登录流程分片：两个
 * 用户的登录窗口并行也不会串，因为 state 是唯一的。TTL 到期清掉。
 * @type {Map<string, { verifier: string, nonce: string, region: string, expiresAt: number }>}
 */
const pending = new Map()

function sweep(now = Date.now()) {
  for (const [key, ctx] of pending) if (ctx.expiresAt <= now) pending.delete(key)
}

/** 上游 accept/UA：poll 用 QoderWork（oauth.go:396-397）。 */
const JSON_HEADERS = { accept: "application/json", "user-agent": "QoderWork" }

/**
 * 把上游的 token 响应归一成 magpie 的 auth。
 * @param {any} auth
 */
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

/** POST/GET 一个 openapi 端点，返回解析后的 JSON；非 2xx 抛带状态的错。 */
async function openapi(url, { method = "GET", headers = {}, body, timeoutMs = 20_000 } = {}) {
  const res = await req(url, {
    method,
    headers: { ...JSON_HEADERS, ...(body ? { "content-type": "application/json" } : {}), ...headers },
    body,
    timeoutMs,
  })
  return res
}

/**
 * 取一次用户信息（昵称 / user_type / 组织）。失败返回 undefined —— 昵称拿不到
 * 不该让登录失败，但**更不该编一个**（§五.8）。
 * @param {string} access
 * @param {string} region
 */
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

/**
 * 设备授权：构造登录 URL（纯本地）。
 * @param {string} region
 */
export function deviceSignIn(region) {
  return {
    type: "oauth",
    label: region === REGION_INTL ? "设备码登录（国际 qoder.com）" : "设备码登录（国内 qoder.cn）",
    async authorize() {
      const { verifier, challenge } = makePkce()
      const site = siteOf(region)
      // CN 用带横线的 uuid，Intl 用 32 位无横线（oauth.go:328-336）。poll 两种
      // 都收，这里保持与官方客户端一致。
      const nonce = region === REGION_INTL ? crypto.randomUUID().replaceAll("-", "") : crypto.randomUUID()
      const machineId = machineIdentityFor("").machineId
      const now = Date.now()
      const state = `qoder-${now}`
      pending.set(state, { verifier, nonce, region, expiresAt: now + LOGIN_TTL_MS })
      sweep(now)

      // Sft：/device/selectAccounts（PKCE + 设备身份 + client_id）
      const inner = `${site.website}${PATH_DEVICE_SELECT}?${qs({
        challenge,
        challenge_method: "S256",
        nonce,
        machine_id: machineId,
        client_id: CLIENT_ID,
        redirect_uri: site.redirectUri, // CN 为空 → qs 丢弃（与官方客户端一致）
      })}`
      // Nft：套进 /users/sign-in?biz_variant=qoder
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

/**
 * 轮询到授权完成为止。
 * 404 / 202 = 用户在页面上还没点完；200 但没有 token 也当 pending（oauth.go:414-416）。
 * @param {{ nonce: string, verifier: string, region: string }} ctx
 * @param {AbortSignal} [signal]
 */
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

/**
 * 上游的有效期字段（oauth.go deviceExpiryUnix）：
 * poll 回 `expires_in`（**毫秒**），refresh 回 `expires_at`（RFC3339）。
 * @param {any} data
 */
export function expiryFrom(data, now = Date.now()) {
  const rel = Number(data?.expires_in ?? 0)
  if (Number.isFinite(rel) && rel > 0) return now + rel // 已经是毫秒
  const abs = String(data?.expires_at ?? "").trim()
  if (abs) {
    const t = Date.parse(abs)
    if (!Number.isNaN(t)) return t
  }
  return now + DEFAULT_TOKEN_TTL_MS
}

/**
 * PAT 授权：pt- → jt-/jrt-。
 * @param {string} region
 */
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
      // ⚠ 不要在这里校验 PAT：宿主的形状检查会**不带参数**调一次 authorize()，
      //   在这里抛就等于「这个登录方式坏了」。校验留到 callback()。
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

/**
 * 全部登录方式。设备码两条（国内/国际）+ PAT 两条。
 *
 * 为什么按区域摆成两个方法而不是一个「区域下拉」：magpie 的登录方式本身就是
 * 用户可见的选项，多一个下拉就多一步状态；而区域是**账号属性**，选错区的账号
 * 永远连不上自己的 openapi（region.go 的整段注释）。
 */
export function methods() {
  return [deviceSignIn(REGION_CN), deviceSignIn(REGION_INTL), patSignIn(REGION_CN), patSignIn(REGION_INTL)]
}

export const _internals = { pending, sweep, authOf, openapi }