import { createCipheriv, createHash, randomBytes, randomUUID, publicEncrypt, constants } from "node:crypto"
import { serverPubKeyPem } from "./cosy-key.mjs"
import { COSY_VERSION, QODER_UA } from "./context.mjs"

const CUSTOM_ALPHABET = "_doRTgHZBKcGVjlvpC,@aFSx#DPuNJme&i*MzLOEn)sUrthbf%Y^w.(kIQyXqWA!"
const STD_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
const CUSTOM_PAD = "$"

const CUSTOM_INDEX = new Map([...CUSTOM_ALPHABET].map((c, i) => [c, i]))

const STD_INDEX = new Map([...STD_ALPHABET].map((c, i) => [c, i]))

function swapThirds(s) {
  const n = s.length
  const a = Math.floor(n / 3)
  if (a === 0) return s
  return s.slice(n - a) + s.slice(a, n - a) + s.slice(0, a)
}

function unswapThirds(s) {
  const n = s.length
  const a = Math.floor(n / 3)
  if (a === 0) return s

  const tail = s.slice(0, a)
  const middle = s.slice(a, n - a)
  const head = s.slice(n - a)
  return head + middle + tail
}

export function qoderEncode(plain) {
  const bytes = typeof plain === "string" ? Buffer.from(plain, "utf8") : Buffer.from(plain)
  const std = bytes.toString("base64")
  const mapped = [...std].map((c) => (c === "=" ? CUSTOM_PAD : CUSTOM_ALPHABET[STD_INDEX.get(c) ?? 0])).join("")
  return swapThirds(mapped)
}

export function qoderDecode(wire) {
  const unswapped = unswapThirds(String(wire))
  const std = [...unswapped]
    .map((c) => {
      if (c === CUSTOM_PAD) return "="
      const v = CUSTOM_INDEX.get(c)
      return v === undefined ? "A" : STD_ALPHABET[v]
    })
    .join("")
  return Buffer.from(std, "base64").toString("utf8")
}

export function hexUuid() {
  return randomUUID().replaceAll("-", "")
}

export function sortedCompactJson(map) {
  const keys = Object.keys(map).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${JSON.stringify(map[k])}`).join(",")}}`
}

function aesCbcEncrypt(plain, tempKey) {
  const key = Buffer.from(tempKey, "utf8")
  if (key.length !== 16) throw new Error(`COSY tempKey 必须是 16 字节，收到 ${key.length}`)
  const cipher = createCipheriv("aes-128-cbc", key, key)
  return Buffer.concat([cipher.update(plain, "utf8"), cipher.final()])
}

const HOST_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

function keystream(uid, salt, n) {

  const chunks = []
  let total = 0
  for (let counter = 0; total < n; counter += 1) {
    const d = createHash("sha512").update(`${salt}:${uid}:${counter}`).digest()
    chunks.push(d)
    total += d.length
  }
  return Buffer.concat(chunks).subarray(0, n)
}

function md5Hex(text) {
  return createHash("md5").update(text, "utf8").digest("hex")
}

function simulatedHostname(rawHostname) {
  const raw = String(rawHostname ?? "").trim()
  if (/^DESKTOP-[A-Z0-9]{7}$/i.test(raw)) return raw.toUpperCase()
  const sum = createHash("sha256").update(`hostname:${raw}`).digest()
  let out = ""
  for (let i = 0; i < 7; i += 1) out += HOST_ALPHABET[sum[i] % HOST_ALPHABET.length]
  return `DESKTOP-${out}`
}

export function machineIdentityFor(uid, opts = {}) {
  const u = String(uid ?? "").trim() || "anonymous"

  const tokenRaw = Buffer.alloc(66)
  tokenRaw[0] = 0x3f
  tokenRaw[1] = 0x58
  tokenRaw[2] = 0x00
  keystream(u, "qd-sim-token", 63).copy(tokenRaw, 3)

  const typeKs = keystream(u, "qd-sim-type", 9)
  const codeKs = keystream(u, "qd-sim-code", 9)
  const hex8 = (buf) => buf.subarray(0, 4).toString("hex")

  const tail8 = (buf) => buf.subarray(4, 8).toString("hex")

  return {
    machineId: md5Hex(`machine:${u}`),
    machineToken: tokenRaw.toString("base64url"),
    machineType: `${hex8(typeKs)}91${tail8(typeKs)}`,
    machineCode: `${hex8(codeKs)}00${tail8(codeKs)}`,
    machineOS: "x86_64_win32",
    machineHostname: simulatedHostname(opts.hostname ?? hostnameSafe()),
  }
}

function hostnameSafe() {
  try {

    const { hostname } = process.getBuiltinModule?.("node:os") ?? {}
    return typeof hostname === "function" ? hostname() : ""
  } catch {
    return ""
  }
}

export function newCosySession(identity, opts = {}) {
  const uid = String(identity.uid ?? "")
  const machine = machineIdentityFor(uid || identity.name || "", { hostname: opts.hostname })

  const tempKey = hexUuid().slice(0, 16)

  const idMap = {
    name: String(identity.name ?? ""),
    aid: String(identity.aid ?? ""),
    uid,
    yx_uid: String(identity.yx_uid ?? ""),
    organization_id: String(identity.organization_id ?? ""),
    organization_name: String(identity.organization_name ?? ""),
    user_type: String(identity.user_type ?? ""),
    security_oauth_token: String(identity.security_oauth_token ?? ""),
    refresh_token: String(identity.refresh_token ?? ""),
  }

  const infoPlain = sortedCompactJson(idMap)
  const info = aesCbcEncrypt(infoPlain, tempKey).toString("base64")

  let cosyKey
  try {
    cosyKey = publicEncrypt(
      { key: opts.pubkey ?? serverPubKeyPem(), padding: constants.RSA_PKCS1_PADDING },
      Buffer.from(tempKey, "utf8"),
    ).toString("base64")
  } catch (err) {
    throw new Error(
      `COSY 会话建立失败：上游 RSA 公钥不可用（${err?.code ?? err?.message ?? err}）。` +
        "这把钥匙在 cosy-key.mjs 里，可用环境变量 MAGPIE_QODER_COSY_PUBKEY 覆盖（PEM 或 base64 DER）。",
    )
  }

  return {
    machineId: machine.machineId,
    machineToken: machine.machineToken,
    machineType: machine.machineType,
    machineOS: machine.machineOS,
    machineHostname: machine.machineHostname,
    tempKey,
    cosyKey,
    info,
  }
}

export function cosyBearer(session, body, rawUrl, nowSeconds = Math.floor(Date.now() / 1000)) {
  const url = new URL(rawUrl)

  let pathSig = url.pathname
  if (pathSig.startsWith("/algo")) pathSig = pathSig.slice("/algo".length)

  const payload = sortedCompactJson({
    cosyVersion: COSY_VERSION,
    ideVersion: "",
    info: session.info,
    requestId: randomUUID(),
    version: "v1",
  })
  const payloadB64 = Buffer.from(payload, "utf8").toString("base64")
  const date = String(nowSeconds)
  const sig = createHash("md5")
    .update(`${payloadB64}\n${session.cosyKey}\n${date}\n${body}\n${pathSig}`, "utf8")
    .digest("hex")
  return { bearer: `Bearer COSY.${payloadB64}.${sig}`, date, payloadB64, pathSig }
}

export function cosyHeaders(session, opts) {
  const { date, bearer } = cosyBearer(session, opts.body, opts.url)
  const accept = opts.accept ?? (opts.sse ? "text/event-stream" : "application/json")

  const headers = {
    "cosy-data-policy": "AGREE",
    "content-type": "application/json",
    "cosy-machinetype": session.machineType,
    "cosy-clienttype": "5",
    "cosy-date": date,
    "cosy-user": opts.uid,
    "cosy-key": session.cosyKey,
    accept,
    "cosy-clientip": "169.254.198.161",
    authorization: bearer,
    "accept-encoding": "identity",
    "cosy-version": COSY_VERSION,
    "cosy-machineid": session.machineId,
    "cosy-machinetoken": session.machineToken,
    "login-version": "v2",
    "user-agent": QODER_UA,
  }
  if (opts.sse) headers["cache-control"] = "no-cache"
  if (opts.modelKey) {
    headers["x-model-key"] = opts.modelKey
    headers["x-model-source"] = "system"
  }
  return headers
}

const PKCE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"

export function makePkce() {
  const raw = randomBytes(64)
  let verifier = ""
  for (let i = 0; i < 64; i += 1) verifier += PKCE_ALPHABET[raw[i] % PKCE_ALPHABET.length]
  const challenge = createHash("sha256").update(verifier, "utf8").digest("base64url")
  return { verifier, challenge }
}

export const _internals = { swapThirds, unswapThirds, aesCbcEncrypt, keystream, simulatedHostname, CUSTOM_ALPHABET }
