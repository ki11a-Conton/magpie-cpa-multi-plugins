// MiMo (小米) — sites, model catalogue and per-lane wire constants.
//
// Ported from `upstream/cpa-multi-plugins/plugins/mimo` (MIT): main.go constants,
// session.go region table, models.go catalogue. Two lanes, both real:
//
//   key lane    official CLI OAuth credential (`sk`, permanent) →
//               POST {baseURL}/chat/completions, `Authorization: Bearer sk`,
//               `X-Mimo-Source: mimocode-cli`
//   cookie lane adopted desktop SSO session (passToken → minted serviceToken) →
//               POST {regionBase}/route/chat/completions, no Authorization,
//               `X-Mimo-Source: mimocode-cli-free`, `X-Client-Version`, ticket cookie
//
// The `X-Mimo-Source` strings are the official ones (desktop bundle / CLI); do not
// invent variants.

import { configModel } from "../../core/models.mjs"

export const PROVIDER = "cpa-mimo"
export const PROVIDER_NAME = "CPA MiMo 小米"
export const NPM = "@ai-sdk/openai-compatible"

/** Key lane default when the credential carries no base URL. */
export const DEFAULT_KEY_BASE = "https://api.xiaomimimo.com/v1"
/** OAuth authorize host (CLI parity). */
export const PLATFORM_BASE = "https://platform.xiaomimimo.com"
/** Passport host for the serviceLogin → STS exchange. */
export const SERVICE_LOGIN_BASE = "https://account.xiaomi.com"

export const LANE_KEY = "key"
export const LANE_COOKIE = "cookie"

export const SOURCE_KEY_LANE = "mimocode-cli"
export const SOURCE_COOKIE_LANE = "mimocode-cli-free"
/** Desktop build the cookie-lane fingerprint was verified against. */
export const CLIENT_VERSION = "26.922.222056"

/** Official region table (desktop bundle). `cn` is the domestic default. */
export const REGION_BASES = Object.freeze({
  cn: "https://mimo-server-cn.xiaomimimo.com/api",
  sgp: "https://mimo-server-sgp.xiaomimimo.com/api",
  ru: "https://mimo-server-ru.xiaomimimo.com/api",
  in: "https://mimo-server-in.xiaomimimo.com/api",
})
export const REGION_DEFAULT = "cn"
/** Regions whose passport sid is measured (ru/in were never observed → refuse to guess). */
export const REGION_SIDS = Object.freeze({ sgp: "mimosgp", cn: "mimopc" })

export const MODELS = Object.freeze([
  { id: "mimo-auto", name: "MiMo Auto", context: 1_000_000, output: 128_000 },
  { id: "mimo-flash", name: "MiMo Flash", context: 1_000_000, output: 128_000 },
  { id: "mimo-pro", name: "MiMo Pro", context: 1_000_000, output: 128_000 },
])

/** Static catalogue: the desktop's `uw` template (vision, tools, reasoning, 1e6). */
export function staticModels() {
  /** @type {Record<string, any>} */
  const out = {}
  for (const m of MODELS) {
    out[m.id] = configModel({
      id: m.id,
      name: m.name,
      context: m.context,
      output: m.output,
      vision: true,
      tools: true,
      reasoning: true,
      attachment: true,
    })
  }
  return out
}

/** `mimo-auto` lands on `mimo-pro` on both lanes (desktop EE/k6 parity). */
export function resolveAutoModel(model) {
  const id = String(model ?? "").trim()
  if (id === "mimo-auto") return "mimo-pro"
  if (id.endsWith("/mimo-auto")) return `${id.slice(0, -"/mimo-auto".length)}/mimo-pro`
  return id
}

/**
 * The public sk gateway only serves versioned ids: bare aliases answer
 * 400 "Unsupported model". The map is exactly the gateway's own rewrite output.
 */
export function skLaneModelId(model) {
  const i = model.lastIndexOf("/")
  const head = i >= 0 ? model.slice(0, i + 1) : ""
  let seg = i >= 0 ? model.slice(i + 1) : model
  if (seg === "mimo-pro") seg = "mimo-v2.6-pro"
  else if (seg === "mimo-flash") seg = "mimo-v2.6-flash"
  return head + seg
}

/** Strip the host's `provider/` prefix, if any. */
export function stripProviderPrefix(model) {
  const s = String(model ?? "")
  const i = s.indexOf("/")
  return i > 0 ? s.slice(i + 1) : s
}

/** Outbound-body fields the desktop never sends; the plugin strips them too. */
export const PRIVACY_STRIP_FIELDS = Object.freeze([
  "user",
  "metadata",
  "service_tier",
  "logprobs",
  "top_logprobs",
  "logit_bias",
])

/** The upstream's "model not in this key's allowlist" complaint (CN/EN shapes). */
const MODEL_ALLOWLIST_RE =
  /该模型不在[\s\S]{0,8}(Key|key|密钥)[\s\S]{0,12}可用模型范围|模型[\s\S]{0,6}不在[\s\S]{0,8}可用模型范围|model[\s\S]{0,20}not[\s\S]{0,10}(in|within)[\s\S]{0,20}(key|api[\s_-]*key)[\s\S]{0,20}(model[\s_-]*)?(range|allowlist|list)/i

export function isModelAllowlistError(text) {
  return MODEL_ALLOWLIST_RE.test(String(text ?? ""))
}

/** Region base for a credential: pinned region > configured region > cn. */
export function regionBaseFor(cred, configuredRegion) {
  const pinned = String(cred?.region ?? "").toLowerCase()
  if (REGION_BASES[pinned]) return REGION_BASES[pinned]
  const mode = String(configuredRegion ?? "").toLowerCase()
  if (REGION_BASES[mode]) return REGION_BASES[mode]
  return REGION_BASES[REGION_DEFAULT]
}

/** Where this credential's chat traffic goes. */
export function chatEndpoint(cred, configuredRegion) {
  if (cred?.lane === LANE_COOKIE) return `${regionBaseFor(cred, configuredRegion).replace(/\/+$/, "")}/route/chat/completions`
  const base = String(cred?.baseURL ?? "").trim() || DEFAULT_KEY_BASE
  return `${base.replace(/\/+$/, "")}/chat/completions`
}

/** Where this credential's `/user/*` quota surface lives. */
export function usageEndpointBase(cred, configuredRegion) {
  if (cred?.lane === LANE_COOKIE) return regionBaseFor(cred, configuredRegion)
  const mode = String(configuredRegion ?? "").toLowerCase()
  if (REGION_BASES[mode]) return REGION_BASES[mode]
  return REGION_BASES.sgp // the sk itself is region-free; the bundle defaults intl usage to sgp
}

/** Key-lane request headers. */
export function keyLaneHeaders(sk) {
  return {
    "content-type": "application/json",
    accept: "text/event-stream, application/json",
    authorization: `Bearer ${sk}`,
    "x-mimo-source": SOURCE_KEY_LANE,
  }
}

/** Cookie-lane request headers (desktop engine-lane fingerprint). */
export function cookieLaneHeaders(cookieHeader, clientVersion = CLIENT_VERSION) {
  return {
    "content-type": "application/json",
    accept: "text/event-stream, application/json",
    "x-mimo-source": SOURCE_COOKIE_LANE,
    "x-client-version": String(clientVersion || CLIENT_VERSION),
    ...(cookieHeader ? { cookie: cookieHeader } : {}),
  }
}

export const BOOTSTRAP_NAMES = Object.freeze(["passToken", "userId", "cUserId", "uLocale"])

/** Prefer `.account.xiaomi.com` over the bare `.xiaomi.com` mirror when de-duping. */
export function rankAccountHost(domain) {
  const d = String(domain ?? "").trim().replace(/^\./, "").toLowerCase()
  if (d === "account.xiaomi.com" || d.endsWith(".account.xiaomi.com")) return 0
  if (d === "xiaomi.com" || d.endsWith(".xiaomi.com")) return 1
  return 2
}

export function isUpstreamHost(domain) {
  const d = String(domain ?? "").trim().replace(/^\./, "").toLowerCase()
  return d === "xiaomimimo.com" || d.endsWith(".xiaomimimo.com")
}

/** The exchange's cookie set: passToken/userId/cUserId/uLocale, account host preferred. */
export function pickBootstrap(cookies) {
  /** @type {Map<string, any>} */
  const byName = new Map()
  for (const c of cookies ?? []) {
    if (!BOOTSTRAP_NAMES.includes(c?.name)) continue
    if (!String(c?.value ?? "").trim()) continue
    const prev = byName.get(c.name)
    if (!prev || rankAccountHost(c.domain) < rankAccountHost(prev.domain)) byName.set(c.name, c)
  }
  return BOOTSTRAP_NAMES.map((n) => byName.get(n)).filter(Boolean)
}

/**
 * Chat Cookie header, in the bundle's order: userId → serviceToken → cUserId → <sid>_ph.
 * A bare serviceToken answers 302; the ordered set answers 200 (measured).
 */
export function buildCookieHeader(cookies, sid) {
  // Without a minted ticket the request must bounce cookieless and enter the
  // re-mint ladder; account-domain bootstrap rows must never leak upstream.
  if (!(cookies ?? []).some((c) => c?.name === "serviceToken" && String(c?.value ?? "").trim())) return ""
  const ph = sid ? `${sid}_ph` : ""
  const pick = (name) => {
    if (!name) return undefined
    let upstream
    let any
    for (const c of cookies ?? []) {
      if (c?.name !== name || !String(c?.value ?? "").trim()) continue
      if (!upstream && isUpstreamHost(c.domain)) upstream = c
      if (!any) any = c
    }
    return (upstream ?? any)?.value
  }
  return ["userId", "serviceToken", "cUserId", ph]
    .map((name) => {
      const v = pick(name)
      return v === undefined ? "" : `${name}=${v}`
    })
    .filter(Boolean)
    .join("; ")
}