// COSY 信封 —— Qoder 推理请求的整套请求签名。
//
// 纯函数移植自 upstream/cpa-multi-plugins/plugins/qoder/：
//   · encoding.go          自定义 base64（换字母表 + 三段重排）
//   · sign.go              RSA 包 AES 会话密钥 + AES-CBC 身份块 + MD5 请求签名
//   · machine_identity.go  按 uid 派生的稳定设备身份（模拟官方 runtime-info 输出形状）
//   · oauth.go             makePKCE
//
// 为什么值得单独一个文件：这里是**唯一**会「看起来跑通了但其实上游拒收」的地方。
// 编解码/签名任一字节不对，上游给的是一句 403 Signature invalid，看不出哪一步错，
// 所以每段都可独立测试（tests/qoder-protocol.test.mjs）。

import { createCipheriv, createHash, randomBytes, randomUUID, publicEncrypt, constants } from "node:crypto"
import { serverPubKeyPem } from "./cosy-key.mjs"
import { COSY_VERSION, QODER_UA } from "./context.mjs"

// ── 自定义 base64（encoding.go）────────────────────────────────────────────────
// 字母表含 `,@#&*()%^w.(kIQyXqWA!` 这些在标准 base64 里不存在的字符 ——
// 用标准 encoder 再替换字符是**错**的，必须自己按 6 bit 输出。
const CUSTOM_ALPHABET = "_doRTgHZBKcGVjlvpC,@aFSx#DPuNJme&i*MzLOEn)sUrthbf%Y^w.(kIQyXqWA!"
const STD_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
const CUSTOM_PAD = "$"

/** @type {Map<string, number>} */
const CUSTOM_INDEX = new Map([...CUSTOM_ALPHABET].map((c, i) => [c, i]))
/** @type {Map<string, number>} */
const STD_INDEX = new Map([...STD_ALPHABET].map((c, i) => [c, i]))

/**
 * 把标准 base64 串按 encoding.go 的规则重排：
 * `rearranged = std[n-a:] + std[a:n-a] + std[:a]`，其中 a = n/3。
 * 注意 a 是对**字符数**取整，不是字节数。
 * @param {string} s
 * @returns {string}
 */
function swapThirds(s) {
  const n = s.length
  const a = Math.floor(n / 3)
  if (a === 0) return s
  return s.slice(n - a) + s.slice(a, n - a) + s.slice(0, a)
}

/** swapThirds 的逆运算（对称操作，做三次等于不做，但这里直接反推更清楚）。 */
function unswapThirds(s) {
  const n = s.length
  const a = Math.floor(n / 3)
  if (a === 0) return s
  // rearranged = tail + middle + head，长度分别是 a / n-2a / a
  const tail = s.slice(0, a)
  const middle = s.slice(a, n - a)
  const head = s.slice(n - a)
  return head + middle + tail
}

/**
 * 把明文编成 Qoder 的 wire 形态（encoding.go qoderEncode）。
 * @param {string|Uint8Array} plain
 * @returns {string}
 */
export function qoderEncode(plain) {
  const bytes = typeof plain === "string" ? Buffer.from(plain, "utf8") : Buffer.from(plain)
  const std = bytes.toString("base64") // 标准字母表，带 '='
  const mapped = [...std].map((c) => (c === "=" ? CUSTOM_PAD : CUSTOM_ALPHABET[STD_INDEX.get(c) ?? 0])).join("")
  return swapThirds(mapped)
}

/**
 * qoderEncode 的逆运算。上游的**响应不编码**（Encode=1 只作用于请求体），
 * 所以生产路径用不到它 —— 它存在的意义是让测试能证明编解码是可逆的，
 * 而不是「我们以为它可逆」。
 * @param {string} wire
 * @returns {string}
 */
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

// ── 小工具 ───────────────────────────────────────────────────────────────────
/** 去横线的 uuid（sign.go:127 `ReplaceAll(uuid, "-", "")`）。 */
export function hexUuid() {
  return randomUUID().replaceAll("-", "")
}

/**
 * 键排序后的紧凑 JSON（sign.go jsonSortedCompact）。
 *
 * ⚠ 不能用普通 JSON.stringify：服务端对 `info`/`payload` 的**字节**做 md5，
 *   插入顺序不同就是不同的签名。Go 那边显式排序，这里也必须排。
 * @param {Record<string, string>} map
 * @returns {string}
 */
export function sortedCompactJson(map) {
  const keys = Object.keys(map).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${JSON.stringify(map[k])}`).join(",")}}`
}

/** PKCS#7 补齐后的 AES-128-CBC 加密，key = iv = tempKey（sign.go aesCBCEncrypt）。 */
function aesCbcEncrypt(plain, tempKey) {
  const key = Buffer.from(tempKey, "utf8")
  if (key.length !== 16) throw new Error(`COSY tempKey 必须是 16 字节，收到 ${key.length}`)
  const cipher = createCipheriv("aes-128-cbc", key, key) // node 自动做 PKCS#7
  return Buffer.concat([cipher.update(plain, "utf8"), cipher.final()])
}

// ── 设备身份（machine_identity.go 的 derived 分支）─────────────────────────────
/**
 * 按 uid 派生的稳定伪身份。源里的优先级是「官方 runtime-info 二进制 → 派生」；
 * Node 插件不可能去 spawn 官方 exe（也不该），所以这里只有派生分支。
 *
 * 派生分支的价值：同一账号每次重启都present 同一台「机器」，多账号之间天然隔离。
 * 代价（源里写明了）：定向活动行对模拟身份不可见 —— 与额度无关，只影响活动领取，
 * 而活动领取本来就是 T3 不做的部分。
 */

const HOST_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

/** 可复现的伪随机字节流：sha512(`${salt}:${uid}:${counter}`) 拼接后截断。 */
function keystream(uid, salt, n) {
  /** @type {Buffer[]} */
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

/**
 * 模拟官方主机名：本身就是 DESKTOP-XXXXXXX 形状就照用，否则由真实主机名派生
 * （不把容器 id 之类的东西发到上游）。
 * @param {string} rawHostname
 */
function simulatedHostname(rawHostname) {
  const raw = String(rawHostname ?? "").trim()
  if (/^DESKTOP-[A-Z0-9]{7}$/i.test(raw)) return raw.toUpperCase()
  const sum = createHash("sha256").update(`hostname:${raw}`).digest()
  let out = ""
  for (let i = 0; i < 7; i += 1) out += HOST_ALPHABET[sum[i] % HOST_ALPHABET.length]
  return `DESKTOP-${out}`
}

/**
 * 一个账号的设备身份。**纯函数**：同样的 uid 永远得到同样的身份。
 * @param {string} uid
 * @param {{ hostname?: string }} [opts]
 * @returns {{ machineId: string, machineToken: string, machineType: string, machineCode: string,
 *             machineOS: string, machineHostname: string }}
 */
export function machineIdentityFor(uid, opts = {}) {
  const u = String(uid ?? "").trim() || "anonymous"
  // 66 字节 = 固定 3 字节头 3f 58 00（base64 渲染恒为 "P1gA"）+ 63 字节派生体
  const tokenRaw = Buffer.alloc(66)
  tokenRaw[0] = 0x3f
  tokenRaw[1] = 0x58
  tokenRaw[2] = 0x00
  keystream(u, "qd-sim-token", 63).copy(tokenRaw, 3)

  const typeKs = keystream(u, "qd-sim-type", 9)
  const codeKs = keystream(u, "qd-sim-code", 9)
  const hex8 = (buf) => buf.subarray(0, 4).toString("hex")
  // %x 后取前 8 位：hex8 只取 4 字节，等价于 Go 的 [:8]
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

/** os.hostname() 失败时给一个官方形状的兜底。 */
function hostnameSafe() {
  try {
    // 延迟 require：这个模块被 import 时不该碰系统环境（测试里也一样）
    const { hostname } = process.getBuiltinModule?.("node:os") ?? {}
    return typeof hostname === "function" ? hostname() : ""
  } catch {
    return ""
  }
}

// ── COSY 会话（sign.go newCosySession）────────────────────────────────────────
/**
 * @typedef {{
 *   name: string, aid: string, uid: string, yx_uid: string,
 *   organization_id: string, organization_name: string, user_type: string,
 *   security_oauth_token: string, refresh_token: string,
 * }} CosyIdentity
 */

/**
 * 为一份凭据建一个会话。`info` 里塞的是账号身份 + **当前** access/refresh token，
 * 所以 token 一换就必须重建（refresh 钩子会清缓存，见 loader.mjs）。
 * @param {Partial<CosyIdentity>} identity
 * @param {{ hostname?: string, pubkey?: string }} [opts]
 */
export function newCosySession(identity, opts = {}) {
  const uid = String(identity.uid ?? "")
  const machine = machineIdentityFor(uid || identity.name || "", { hostname: opts.hostname })

  // 16 个十六进制字符 = 16 个 ASCII 字节，正好是 AES-128 的 key/iv
  const tempKey = hexUuid().slice(0, 16)

  /** @type {Record<string, string>} */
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

/**
 * 一次请求的 `Authorization` + `Cosy-Date`（sign.go buildBearer）。
 * @param {ReturnType<typeof newCosySession>} session
 * @param {string} body wire 形态（**已经** qoderEncode 的请求体）
 * @param {string} rawUrl 完整 URL
 * @param {number} [nowSeconds]
 */
export function cosyBearer(session, body, rawUrl, nowSeconds = Math.floor(Date.now() / 1000)) {
  const url = new URL(rawUrl)
  // 签名只覆盖去掉 "/algo" 前缀的 path（sign.go:171-174）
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

/**
 * 推理请求的完整头集（sign.go headers() + main.go applyCosyHeaders 的
 * x-model-key / x-model-source）。
 * @param {ReturnType<typeof newCosySession>} session
 * @param {{ uid: string, body: string, url: string, sse?: boolean, modelKey?: string, accept?: string }} opts
 * @returns {Record<string, string>}
 */
export function cosyHeaders(session, opts) {
  const { date, bearer } = cosyBearer(session, opts.body, opts.url)
  const accept = opts.accept ?? (opts.sse ? "text/event-stream" : "application/json")
  /** @type {Record<string, string>} */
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

// ── PKCE（oauth.go makePKCE）───────────────────────────────────────────────────
const PKCE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"

/**
 * @returns {{ verifier: string, challenge: string }}
 */
export function makePkce() {
  const raw = randomBytes(64)
  let verifier = ""
  for (let i = 0; i < 64; i += 1) verifier += PKCE_ALPHABET[raw[i] % PKCE_ALPHABET.length]
  const challenge = createHash("sha256").update(verifier, "utf8").digest("base64url")
  return { verifier, challenge }
}

/** 供测试注入时间/随机源时用；生产路径不要碰。 */
export const _internals = { swapThirds, unswapThirds, aesCbcEncrypt, keystream, simulatedHostname, CUSTOM_ALPHABET }
