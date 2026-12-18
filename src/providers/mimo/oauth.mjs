// MiMo's key-lane login: the official CLI's browser OAuth.
//
//   1. generate an X25519 key pair, publish the SPKI DER as the `pk` parameter
//   2. run a loopback callback server on a random port
//   3. open {platform}/authorize?pk=…&redirect_uri=http://localhost:<port>/&kn=mimocode&key_name=…
//   4. the platform redirects back with `?u=` = ephemeralPub(32) ‖ nonce(12) ‖ ciphertext ‖ tag(16),
//      AES-256-GCM keyed by SHA256(ECDH)
//   5. the plaintext is { sk, uid, url } — `sk` is a permanent credential, so there
//      is nothing to renew later (a 401 means sign in again)
//
// Faithful port of `plugins/mimo/oauth.go` (MIT). The decrypt is the only subtle
// part: the blob's tag is appended, while Node's AES-GCM wants it set separately.

import { createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync } from "node:crypto"

/** DER SPKI header of an X25519 public key; the platform sends the raw 32-byte point. */
const SPKI_X25519_PREFIX = Buffer.from("302a300506032b656e032100", "hex")

/** One authorize URL + the private key that can decrypt its callback. */
export function newX25519() {
  const { publicKey, privateKey } = generateKeyPairSync("x25519")
  const spki = publicKey.export({ type: "spki", format: "der" })
  return { pk: spki.toString("base64url"), privateKey }
}

/**
 * Decrypt the platform's `u` callback parameter.
 * @param {import("node:crypto").KeyObject} privateKey
 * @param {string} blob base64url
 * @returns {{ sk: string, uid?: string, url?: string }}
 */
export function decryptOAuthBlob(privateKey, blob) {
  const buf = Buffer.from(String(blob ?? "").trim(), "base64url")
  // ephemeralPublicKey(32) + nonce(12) + ciphertext + tag(16)
  if (buf.length < 32 + 12 + 16 + 1) throw new Error(`回调载荷太短（${buf.length} 字节）`)

  const ephemeralPub = buf.subarray(0, 32)
  const nonce = buf.subarray(32, 44)
  const tag = buf.subarray(buf.length - 16)
  const ciphertext = buf.subarray(44, buf.length - 16)

  const ephemeralKey = createPublicKey({
    key: Buffer.concat([SPKI_X25519_PREFIX, ephemeralPub]),
    format: "der",
    type: "spki",
  })
  const shared = diffieHellman({ privateKey, publicKey: ephemeralKey })
  const key = createHash("sha256").update(shared).digest()

  const decipher = createDecipheriv("aes-256-gcm", key, nonce)
  decipher.setAuthTag(tag)
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()])

  /** @type {any} */
  const parsed = JSON.parse(plain.toString("utf8"))
  if (!String(parsed?.sk ?? "").trim()) throw new Error("回调里没有 sk")
  return parsed
}

/** The CLI's key naming convention: a stable per-install authorize record name. */
export function newKeyName() {
  const bytes = generateKeyPairSync("x25519") // not used for the name; kept for entropy parity
  void bytes
  return `mimo-code-cli-key-${Array.from({ length: 4 }, () => Math.floor(Math.random() * 256).toString(16).padStart(2, "0")).join("")}`
}

/**
 * Build the authorize URL. Parameter order and escaping match the CLI
 * (`URLSearchParams` → `%XX`), because the platform compares `kn` literally.
 */
export function buildAuthorizeURL(platform, pk, redirectUri, keyName) {
  const params = new URLSearchParams({
    pk,
    redirect_uri: redirectUri,
    kn: "mimocode",
    key_name: keyName,
  })
  return `${String(platform).replace(/\/+$/, "")}/authorize?${params.toString()}`
}

/**
 * Run the loopback server for one login flow.
 * Resolves with the decrypted payload as soon as the browser hits it.
 * @param {{ platform: string, timeoutMs?: number }} opts
 */
export async function openLoopbackLogin(opts) {
  const { createServer } = await import("node:http")
  const platform = String(opts.platform).replace(/\/+$/, "")
  const timeoutMs = opts.timeoutMs ?? 6 * 60_000
  const { pk, privateKey } = newX25519()
  const keyName = newKeyName()

  /** @type {(value: any) => void} */
  let settle
  /** @type {(err: Error) => void} */
  let fail
  const result = new Promise((resolve, reject) => {
    settle = resolve
    fail = reject
  })

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    const blob = url.searchParams.get("u")
    if (!blob) {
      res.writeHead(302, { location: `${platform}/authorize/callback?status=error&message=missing_data` })
      res.end()
      return
    }
    let payload
    try {
      payload = decryptOAuthBlob(privateKey, blob)
    } catch (err) {
      res.writeHead(302, { location: `${platform}/authorize/callback?status=error&message=decrypt_failed` })
      res.end()
      fail(err instanceof Error ? err : new Error(String(err)))
      return
    }
    // Answer the browser first, then settle, so the user never sees a hanging tab.
    res.writeHead(302, { location: `${platform}/authorize/callback?status=success` })
    res.end()
    settle(payload)
  })

  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  // An abandoned login must not keep the host process alive: the listener is a
  // helper, not a reason to stay running (the timeout still closes it).
  server.unref?.()
  const port = server.address().port
  const redirectUri = `http://localhost:${port}/`
  const authorizeUrl = buildAuthorizeURL(platform, pk, redirectUri, keyName)

  const timer = setTimeout(() => fail(new Error("授权超时（6 分钟）")), timeoutMs)
  // Same reason as the listener: a pending login must not hold the host process.
  timer.unref?.()
  const close = () => {
    clearTimeout(timer)
    try {
      server.close()
    } catch {
      /* already closed */
    }
    try {
      server.unref?.()
    } catch {
      /* nothing left to unref */
    }
  }

  return {
    authorizeUrl,
    keyName,
    redirectUri,
    /** Decrypt a pasted callback URL instead of waiting for the loopback hit. */
    fromCallbackUrl(url) {
      const blob = new URL(String(url), "http://127.0.0.1").searchParams.get("u")
      if (!blob) throw new Error("这个地址里没有 u 参数（不是 MiMo 的回调地址）")
      return decryptOAuthBlob(privateKey, blob)
    },
    wait: async () => {
      try {
        return await result
      } finally {
        close()
      }
    },
    close,
  }
}

export { createPrivateKey }