// Client Request Signing V4 —— 智谱客户端的每请求签名（Ed25519 + PoW）。
//
// 移植自 upstream/cpa-multi-plugins/plugins/zcode/signing.go
// （镜像 ZCode 3.9.1 `ClientRequestSigningV4Signer`）。
//
// 全链**fail-open**，与官方客户端一致：门禁关/不可达、握手失败 → 不带签名直接发。
// 判据是「签名是加速器，不是门票」—— 上游对未签名请求照样回 200，只是某些
// 风控通道不认。
//
// 三条消息模板全部用**换行**连接（空格连接被上游拒收，源注释写的是字节级实证）：
//   握手 HMAC   "get_sign_key\n{apiKeyId}\n{ts}\n{nonce}"
//   业务 Ed25519 "{apiKeyId}\n{ts}\n{version}\n{sessionId}\n{nonce}"
//   PoW seed    sha256("{apiKeyId}\nzcode\n{sessionId}\n{ts}") hex[:32]
//   PoW 答案    sha256("{seed}\n{candidate}") 前 8 bit 为 0

import { createDecipheriv, createHash, createHmac, createPrivateKey, hkdfSync, randomBytes, sign as edSign } from "node:crypto"
import { req } from "../../core/http.mjs"
import { identityConfig, llmIdentityHeaders } from "./identity.mjs"
import { PATH_AGENT_CONFIGS, PATH_SIGN_HANDSHAKE, ZCODE_ORIGIN } from "./context.mjs"

export const KDF_SALT = "WD_CLIENT_SIGN_KDF_SALT"
export const KDF_INFO_HMAC = "getSignKey_hmac"
export const KDF_INFO_ED25519 = "ed25519_priv"
const HANDSHAKE_METHOD = "get_sign_key"
const APP_ID = "zcode"
const POW_BITS = 8
const NONCE_BYTES = 16
const POW_NONCE_BYTES = 12
const GATE_TTL_MS = 60 * 60_000
const GATE_FAIL_COOLDOWN_MS = 60_000
const GATE_UNAVAILABLE_COOLDOWN_MS = 30_000

/** 永不免签的路径（signing.go isUnsignedChatPath）。 */
const UNSIGNED_PATHS = new Set([
  "/api/v1/zcode-plan/anthropic/v1/messages",
  "/api/v1/zcode-plan/chat/completions",
  "/api/v1/off-peak/anthropic/v1/messages",
])

/** 上游签名拒绝码，出现才走重签/绕过梯子。 */
export const VERIFY_SIGNATURE_INVALID = "VERIFY_SIGNATURE_INVALID"
export const VERIFY_APIKEY_EXPIRED = "VERIFY_APIKEY_EXPIRED"

/** origin + credential 指纹 → 签名状态。**键里不带明文凭据**。 */
/** @type {Map<string, { gateEnabled: boolean, gateExpiresAt: number, gateNegUntil: number, privateKey: any, bypass: boolean }>} */
const states = new Map()

function stateKey(host, credential) {
  const fp = createHash("sha256").update(String(credential ?? ""), "utf8").digest("hex").slice(0, 16)
  return `${host}|${fp}`
}

function stateFor(host, credential) {
  const key = stateKey(host, credential)
  let st = states.get(key)
  if (!st) {
    st = { gateEnabled: false, gateExpiresAt: 0, gateNegUntil: 0, privateKey: undefined, bypass: false }
    states.set(key, st)
  }
  return st
}

/** HKDF-SHA256，32 字节。 */
function hkdf32(secret, info) {
  return Buffer.from(hkdfSync("sha256", Buffer.from(secret, "utf8"), Buffer.from(KDF_SALT, "utf8"), Buffer.from(info, "utf8"), 32))
}

/**
 * 拆 `{apiKeyId}.{apiKeySecret}`：必须**恰好一个**点，且两段都非空。
 * 单段凭据（bigmodel 回落形态）跳过签名 —— 它本来就没法签。
 * @param {string} credential
 */
export function parseSigningCredential(credential) {
  const s = String(credential ?? "")
  const dot = s.indexOf(".")
  if (dot <= 0 || dot !== s.lastIndexOf(".")) return undefined
  const apiKeyId = s.slice(0, dot)
  const apiKeySecret = s.slice(dot + 1)
  if (!apiKeyId.trim() || !apiKeySecret.trim()) return undefined
  return { apiKeyId, apiKeySecret }
}

/** 握手签名：base64(HMAC-SHA256(HKDF(secret,'getSignKey_hmac'), 模板))。 */
export function handshakeSignature(secret, apiKeyId, ts, nonce) {
  const key = hkdf32(secret, KDF_INFO_HMAC)
  const message = `${HANDSHAKE_METHOD}\n${apiKeyId}\n${ts}\n${nonce}`
  return createHmac("sha256", key).update(message, "utf8").digest("base64")
}

/**
 * 解出 Ed25519 私钥：AES-256-GCM(PKCS8, key=HKDF(secret,'ed25519_priv'),
 * iv=前 12B, AAD=apiKeyId, tag=末 16B)。
 * @param {string} apiKeyId
 * @param {string} secret
 * @param {string} privateCipher base64
 */
export function decryptSigningPrivateKey(apiKeyId, secret, privateCipher) {
  const blob = Buffer.from(String(privateCipher ?? ""), "base64")
  if (blob.length <= 12 + 16) throw new Error("privateCipher 太短")
  const iv = blob.subarray(0, 12)
  const tag = blob.subarray(blob.length - 16)
  const ciphertext = blob.subarray(12, blob.length - 16)
  const key = hkdf32(secret, KDF_INFO_ED25519)
  const decipher = createDecipheriv("aes-256-gcm", key, iv)
  decipher.setAAD(Buffer.from(apiKeyId, "utf8"))
  decipher.setAuthTag(tag)
  const pkcs8 = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  return createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" })
}

/** 一次握手：拿回这个凭据的 Ed25519 私钥。 */
async function performHandshake(origin, apiKeyId, apiKeySecret, now = Date.now()) {
  const ts = String(now)
  const nonce = randomBytes(NONCE_BYTES).toString("hex")
  const sig = handshakeSignature(apiKeySecret, apiKeyId, ts, nonce)
  const credential = `${apiKeyId}.${apiKeySecret}`
  const res = await req(`${origin}${PATH_SIGN_HANDSHAKE}`, {
    method: "POST",
    headers: { authorization: credential, "content-type": "application/json" },
    body: JSON.stringify({ apiKey: credential, nonce, sig, ts }),
    timeoutMs: 10_000,
  })
  if (!res.ok) throw new Error(`handshake_http_${res.status}`)
  const env = res.json ?? {}
  if (Number(env.code) === 500) throw new Error("handshake_server_500")
  if (Number(env.code) !== 200) throw new Error(`handshake_rejected: ${env.msg ?? ""}`)
  const cipher = env.data?.privateCipher
  if (!cipher) throw new Error("handshake_omitted_privateCipher")
  return decryptSigningPrivateKey(apiKeyId, apiKeySecret, cipher)
}

/** PoW：找 candidate 使 sha256(seed + "\n" + candidate) 前 8 bit 为 0。 */
export function createProofOfWork(apiKeyId, sessionId, ts, random = randomBytes) {
  const seed = createHash("sha256")
    .update(`${apiKeyId}\n${APP_ID}\n${sessionId}\n${ts}`, "utf8")
    .digest("hex")
    .slice(0, 32)
  const nonce = random(POW_NONCE_BYTES).toString("hex")
  for (let counter = 0; counter <= 0xffffffff; counter += 1) {
    const candidate = nonce + counter.toString(16).padStart(8, "0")
    const digest = createHash("sha256").update(`${seed}\n${candidate}`, "utf8").digest()
    if (hasLeadingZeroBits(digest, POW_BITS)) return candidate
  }
  throw new Error("PoW 无解（8 bit 前缀）")
}

function hasLeadingZeroBits(buf, bits) {
  const full = Math.floor(bits / 8)
  for (let i = 0; i < full; i += 1) if (buf[i] !== 0) return false
  const remainder = bits % 8
  if (remainder === 0) return true
  const mask = (255 << (8 - remainder)) & 255
  return (buf[full] & mask) === 0
}

/** 业务签名：base64(Ed25519(模板))。 */
export function signBusinessMessage(privateKey, apiKeyId, ts, appVersion, sessionId, nonce) {
  const message = `${apiKeyId}\n${ts}\n${appVersion}\n${sessionId}\n${nonce}`
  return edSign(null, Buffer.from(message, "utf8"), privateKey).toString("base64")
}

/**
 * 门禁探针：GET /api/v1/agent/configs → data.codingPlanSignature.enable。
 * 带 1h 正缓存 + 失败短负缓存。
 */
async function gateEnabled(origin, st, credential, now) {
  if (now < st.gateExpiresAt) return st.gateEnabled
  if (now < st.gateNegUntil) return false

  let enabled = false
  let unavailable = true
  try {
    const res = await req(`${origin}${PATH_AGENT_CONFIGS}`, {
      headers: { ...llmIdentityHeaders(identityConfig()), "x-api-key": credential },
      timeoutMs: 10_000,
    })
    if (res.ok && Number(res.json?.code) === 0) {
      const sig = res.json?.data?.codingPlanSignature
      enabled = sig ? Boolean(sig.enable) : false
      unavailable = false
    }
  } catch {
    unavailable = true
  }

  st.gateEnabled = enabled
  if (unavailable) {
    st.gateNegUntil = now + GATE_UNAVAILABLE_COOLDOWN_MS
  } else {
    // 成功（无论 enabled 还是 disabled）：正缓存 1h，**并清掉负缓存**。
    // Go 源在这里 `st.gateNegUntil = time.Time{}`；不清的话一次网络失败会让
    // 签名在负缓存期内永远关闭，即使网络已经恢复。
    st.gateExpiresAt = now + GATE_TTL_MS
    st.gateNegUntil = 0
  }
  return enabled
}

/** 永不免签的路径？ */
export function isUnsignedChatPath(path) {
  const p = String(path ?? "").replace(/\/+$/, "")
  return UNSIGNED_PATHS.has(p)
}

/**
 * 给一次请求加签名头。
 *
 * @param {Record<string, string>} headers 就地改（会塞 7 个头）
 * @param {{ url: string, credential: string, appVersion: string, sessionId: string,
 *           origin?: string, now?: number }} opts
 * @returns {Promise<boolean>} 是否真的签了
 */
export async function signRequest(headers, opts) {
  try {
    const url = new URL(opts.url)
    if (url.protocol !== "https:") return false
    if (isUnsignedChatPath(url.pathname)) return false
    if (headers["X-Client-Sig"]) return false
    const parsed = parseSigningCredential(opts.credential)
    if (!parsed) return false
    if (!opts.sessionId) return false

    const origin = opts.origin ?? ZCODE_ORIGIN
    const now = opts.now ?? Date.now()
    const st = stateFor(url.host, opts.credential)

    if (st.bypass) return false
    if (!(await gateEnabled(origin, st, opts.credential, now))) return false

    let privateKey = st.privateKey
    if (!privateKey) {
      try {
        privateKey = await performHandshake(origin, parsed.apiKeyId, parsed.apiKeySecret, now)
        st.privateKey = privateKey
      } catch {
        return false // fail-open：签名失败就裸发
      }
    }

    const ts = String(now)
    const nonce = randomBytes(NONCE_BYTES).toString("hex")
    let pow
    try {
      pow = createProofOfWork(parsed.apiKeyId, opts.sessionId, ts)
    } catch {
      return false
    }
    const sig = signBusinessMessage(privateKey, parsed.apiKeyId, ts, opts.appVersion, opts.sessionId, nonce)

    headers["X-Client-Ts"] = ts
    headers["X-Client-Version"] = opts.appVersion
    headers["X-Client-Sig"] = sig
    headers["X-Client-Nonce"] = nonce
    headers["X-App-Id"] = APP_ID
    headers["X-Client-Pow"] = pow
    return true
  } catch {
    // 签名是加速器，任何异常都不该阻断请求
    return false
  }
}

/**
 * 收到 401 VERIFY_* 之后怎么办（signing.go noteVerifyRejection）。
 * @returns {"resign" | "bypass" | ""}
 */
export function noteVerifyRejection(url, credential, second) {
  try {
    const host = new URL(url).host
    const st = stateFor(host, credential)
    if (second) {
      st.bypass = true
      return "bypass"
    }
    st.privateKey = undefined
    return "resign"
  } catch {
    return ""
  }
}

/** 这个 401 是不是签名类拒绝？ */
export function isVerifyFailure(status, text) {
  if (Number(status) !== 401) return false
  let parsed
  try {
    parsed = JSON.parse(String(text ?? ""))
  } catch {
    return false
  }
  if (!parsed || typeof parsed !== "object") return false
  const verdict = (v) => v === VERIFY_SIGNATURE_INVALID || v === VERIFY_APIKEY_EXPIRED
  if (verdict(parsed.msg) || verdict(parsed.reason)) return true
  if (parsed.data && typeof parsed.data === "object" && verdict(parsed.data.reason)) return true
  if (parsed.error && typeof parsed.error === "object") {
    return verdict(parsed.error.reason) || verdict(parsed.error.message)
  }
  return false
}

/** 测试用。 */
export function _resetSigner() {
  states.clear()
}

export function _stateCount() {
  return states.size
}