import { createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync } from "node:crypto"

const SPKI_X25519_PREFIX = Buffer.from("302a300506032b656e032100", "hex")

export function newX25519() {
  const { publicKey, privateKey } = generateKeyPairSync("x25519")
  const spki = publicKey.export({ type: "spki", format: "der" })
  return { pk: spki.toString("base64url"), privateKey }
}

export function decryptOAuthBlob(privateKey, blob) {
  const buf = Buffer.from(String(blob ?? "").trim(), "base64url")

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

  const parsed = JSON.parse(plain.toString("utf8"))
  if (!String(parsed?.sk ?? "").trim()) throw new Error("回调里没有 sk")
  return parsed
}

export function newKeyName() {
  const bytes = generateKeyPairSync("x25519")
  void bytes
  return `mimo-code-cli-key-${Array.from({ length: 4 }, () => Math.floor(Math.random() * 256).toString(16).padStart(2, "0")).join("")}`
}

export function buildAuthorizeURL(platform, pk, redirectUri, keyName) {
  const params = new URLSearchParams({
    pk,
    redirect_uri: redirectUri,
    kn: "mimocode",
    key_name: keyName,
  })
  return `${String(platform).replace(/\/+$/, "")}/authorize?${params.toString()}`
}

export async function openLoopbackLogin(opts) {
  const { createServer } = await import("node:http")
  const platform = String(opts.platform).replace(/\/+$/, "")
  const timeoutMs = opts.timeoutMs ?? 6 * 60_000
  const { pk, privateKey } = newX25519()
  const keyName = newKeyName()

  let settle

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

    res.writeHead(302, { location: `${platform}/authorize/callback?status=success` })
    res.end()
    settle(payload)
  })

  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })

  server.unref?.()
  const port = server.address().port
  const redirectUri = `http://localhost:${port}/`
  const authorizeUrl = buildAuthorizeURL(platform, pk, redirectUri, keyName)

  const timer = setTimeout(() => fail(new Error("授权超时（6 分钟）")), timeoutMs)

  timer.unref?.()
  const close = () => {
    clearTimeout(timer)
    try {
      server.close()
    } catch {

    }
    try {
      server.unref?.()
    } catch {

    }
  }

  return {
    authorizeUrl,
    keyName,
    redirectUri,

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