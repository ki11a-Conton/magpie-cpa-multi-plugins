// Login methods for MiMo. Four real paths, in the order a user should try them:
//
//   1. 小米账号 OAuth  —— key lane; the official CLI flow with a loopback callback
//   2. 粘贴 API Key    —— key lane; works from any machine, including remote hosts
//   3. 粘贴桌面登录态  —— cookie lane; passToken/userId/cUserId, then mint a ticket
//   4. （无）          —— no fake "demo" lane: an unusable method is worse than none
//
// `authorize()` never waits: the loopback server starts, the URL goes back, and all
// waiting happens inside `callback()` (HOOKS 四 · 陷阱 1).

import {
  REGION_SIDS,
  DEFAULT_KEY_BASE,
  PLATFORM_BASE,
  LANE_COOKIE,
  LANE_KEY,
} from "./context.mjs"
import { openLoopbackLogin } from "./oauth.mjs"
import { mintCredential, PassTokenExpired } from "./exchange.mjs"
import { rememberMint } from "./mint-cache.mjs"
import { resolveAccount } from "../../core/account-name.mjs"

/** In-flight OAuth flows, keyed by their authorize record name (never a module-level current). */
const pending = new Map()

/** The account object magpie stores for a key-lane sign-in. */
export function authOfKey({ sk, uid, url, keyName }) {
  const { accountId, uid: id } = resolveAccount({ name: String(uid ?? "").trim() })
  return {
    type: "success",
    access: String(sk).trim(),
    // The platform-issued sk is permanent: `refresh` mirrors it and `expires: 0`
    // tells the host never to renew (a 401 means sign in again).
    refresh: String(sk).trim(),
    expires: 0,
    ...(accountId ? { accountId } : {}),
    ...(id ? { uid: id } : {}),
    metadata: {
      lane: LANE_KEY,
      baseURL: String(url ?? "").trim() || DEFAULT_KEY_BASE,
      ...(keyName ? { keyName } : {}),
      ...(uid ? { uid: String(uid) } : {}),
    },
  }
}

/** The account object for a cookie-lane sign-in (ticket already minted). */
export function authOfCookie(cred) {
  const { accountId, uid } = resolveAccount({ name: String(cred.uid ?? "").trim() })
  // No bearer token exists on this lane — the ticket lives in `metadata.cookies`.
  // `access`/`refresh` still have to be non-empty: an empty `refresh` makes the host
  // skip persisting the account entirely (symptom: "signed in, but no account listed").
  const marker = `cookie-lane${uid ? `:${uid}` : ""}`
  return {
    type: "success",
    access: marker,
    refresh: marker,
    // A service ticket is short-lived, so the host is allowed to renew it.
    expires: Date.now() + 45 * 60_000,
    ...(accountId ? { accountId } : {}),
    ...(uid ? { uid } : {}),
    metadata: {
      lane: LANE_COOKIE,
      region: cred.region ?? "",
      sid: cred.sid ?? "",
      uid: String(cred.uid ?? ""),
      cookies: cred.cookies ?? [],
      ...(cred.exchangedAt ? { exchangedAt: cred.exchangedAt } : {}),
    },
  }
}

/** Pull a `?u=` blob out of whatever the user pasted (full URL, or the blob itself). */
function blobOf(input) {
  const raw = typeof input === "string" ? input : String(input?.callback ?? input?.url ?? Object.values(input ?? {})[0] ?? "")
  if (!raw) return ""
  const m = raw.match(/[?&]u=([^&#\s]+)/)
  if (m) return decodeURIComponent(m[1])
  if (/^[A-Za-z0-9_-]{40,}$/.test(raw.trim())) return raw.trim()
  return ""
}

export function methods() {
  return [
    {
      type: "oauth",
      label: "小米账号 OAuth 登录（推荐）",
      async authorize() {
        const flow = await openLoopbackLogin({ platform: PLATFORM_BASE, timeoutMs: 6 * 60_000 })
        pending.set(flow.keyName, flow)
        return {
          url: flow.authorizeUrl,
          // magpie opens it; the platform redirects to our 127.0.0.1 loopback
          opened: false,
          method: "auto",
          instructions:
            "1) 浏览器会打开小米账号授权页（授权记录名 " +
            flow.keyName +
            "）\n2) 登录并确认授权\n3) 页面会自己跳回本机并被插件接住，窗口可以关掉\n\n" +
            "如果本机不是运行 magpie 的那台机器（远程/Docker），回调跳不回来 —— 请改用「粘贴 API Key」。",
          async callback(url, input, signal) {
            try {
              // A pasted callback URL wins if the host managed to hand one over.
              const blob = blobOf(url) || blobOf(input)
              const payload = blob ? flow.fromCallbackUrl(`?u=${encodeURIComponent(blob)}`) : await flow.wait()
              return authOfKey({ sk: payload.sk, uid: payload.uid, url: payload.url, keyName: flow.keyName })
            } finally {
              pending.delete(flow.keyName)
              flow.close()
              void signal
            }
          },
        }
      },
    },
    {
      type: "api",
      label: "粘贴 API Key（sk-…）",
      placeholder: "sk-…",
      prompts: [
        {
          id: "sk",
          label: "API Key",
          placeholder: "sk-…（在 platform.xiaomimimo.com 创建，或从 CLI 的 auth.json 复制）",
          required: true,
        },
        { id: "baseURL", label: "Base URL（可留空）", placeholder: DEFAULT_KEY_BASE, required: false },
      ],
      async authorize() {
        return {
          url: "",
          opened: true, // nothing to open: this is a paste lane
          method: "auto",
          instructions: "把 MiMo 的 API Key 粘进来即可，不需要打开任何页面。",
          async callback(_url, input) {
            const sk = String(input?.sk ?? input?.apiKey ?? "").trim()
            if (!sk) throw new Error("没有拿到 API Key")
            if (!sk.startsWith("sk-")) throw new Error("API Key 应该以 sk- 开头")
            return authOfKey({ sk, url: String(input?.baseURL ?? "").trim() })
          },
        }
      },
    },
    {
      type: "api",
      label: "粘贴桌面登录态（cookie 通道）",
      placeholder: "passToken=…; userId=…; cUserId=…",
      prompts: [
        {
          id: "cookies",
          label: "Cookie",
          placeholder: "passToken=…; userId=…; cUserId=…; uLocale=zh_CN（从浏览器开发者工具里 account.xiaomi.com 的请求头复制）",
          required: true,
        },
        { id: "region", label: "区域（sgp / cn，留空自动）", placeholder: "sgp", required: false },
      ],
      async authorize() {
        return {
          url: "",
          opened: true,
          method: "auto",
          instructions:
            "这条通道走桌面客户端的免 key 会话：需要 passToken / userId / cUserId 三个 cookie。\n" +
            "提交后插件会立刻向 passport 兑换一次 serviceToken 来验证，兑换不通过会直接报错。",
          async callback(_url, input) {
            const raw = String(input?.cookies ?? "").trim()
            if (!raw) throw new Error("没有拿到 cookies")
            const cookies = raw
              .split(/[;\n]/)
              .map((p) => p.trim())
              .filter(Boolean)
              .map((pair) => {
                const eq = pair.indexOf("=")
                if (eq <= 0) return undefined
                return { name: pair.slice(0, eq).trim(), value: pair.slice(eq + 1).trim(), domain: ".account.xiaomi.com", path: "/", expires: 0 }
              })
              .filter(Boolean)
            if (!cookies.some((c) => c.name === "passToken")) throw new Error("cookies 里没有 passToken")
            const region = String(input?.region ?? "").trim().toLowerCase()
            const cred = {
              lane: LANE_COOKIE,
              uid: cookies.find((c) => c.name === "userId")?.value ?? "",
              region: REGION_SIDS[region] ? region : "",
              sid: "",
              cookies,
            }
            try {
              await mintCredential(cred, { regionMode: region || "auto" })
            } catch (err) {
              if (err instanceof PassTokenExpired) throw new Error(`passToken 已失效：${err.message}`)
              throw new Error(`兑换 serviceToken 失败：${String(err?.message ?? err)}`)
            }
            return authOfCookie(cred)
          },
        }
      },
    },
  ]
}

/** Renewal: key lane never renews; cookie lane re-mints its ticket. */
export async function refresh(auth) {
  const meta = auth?.metadata ?? {}
  if (meta.lane !== LANE_COOKIE) return undefined // permanent sk, nothing to renew
  const cred = {
    lane: LANE_COOKIE,
    uid: String(meta.uid ?? ""),
    region: String(meta.region ?? ""),
    sid: String(meta.sid ?? ""),
    cookies: Array.isArray(meta.cookies) ? meta.cookies : [],
  }
  try {
    await mintCredential(cred, { regionMode: "auto" })
  } catch (err) {
    if (err instanceof PassTokenExpired) {
      throw Object.assign(new Error(`MiMo 桌面登录态已失效，请重新导入：${err.message}`), { signIn: "expired" })
    }
    throw err
  }
  rememberMint(cred)
  return {
    expires: Date.now() + 45 * 60_000,
    metadata: { ...meta, region: cred.region ?? "", sid: cred.sid ?? "", cookies: cred.cookies, exchangedAt: cred.exchangedAt },
  }
}

export { pending }