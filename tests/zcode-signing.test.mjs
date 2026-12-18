// ZCode V4 签名 —— 纯密码学，不出网。
//
// 这里最有价值的一条是「把私钥自己加一遍密再解回来」：只有真正按上游的
// HKDF/GCM 参数走一遍，才能证明 decryptSigningPrivateKey 的 salt/info/AAD
// 一个都没写错。写错了上游只回 401 VERIFY_SIGNATURE_INVALID。

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// ⚠ 测试**不许**碰真实的 ~/.cache/magpie：core 的 cacheRoot() 读这个变量，
//   而多个测试文件在无参 `node --test` 下是并发跑的 —— 共用一份模型快照会互相踩，
//   表现成「别人的测试随机失败」。每个文件一个独立临时目录，进程退出就不管了。
process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-zcode-signing-"))

import test from "node:test"
import assert from "node:assert/strict"
import {
  createCipheriv,
  createHash,
  createHmac,
  createPublicKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign as edSign,
  verify as edVerify,
} from "node:crypto"

import {
  decryptSigningPrivateKey,
  handshakeSignature,
  parseSigningCredential,
  createProofOfWork,
  signBusinessMessage,
  isVerifyFailure,
  isUnsignedChatPath,
  signRequest,
  noteVerifyRejection,
  _resetSigner,
  VERIFY_SIGNATURE_INVALID,
  KDF_SALT,
  KDF_INFO_ED25519,
} from "../src/providers/zcode/signing.mjs"

function hkdf32(secret, info) {
  return Buffer.from(hkdfSync("sha256", Buffer.from(secret, "utf8"), Buffer.from(KDF_SALT, "utf8"), Buffer.from(info, "utf8"), 32))
}

/** 造一个和上游同形状的 privateCipher：AES-256-GCM(iv 前 12B, AAD=apiKeyId, tag 末 16B)。 */
function makePrivateCipher(apiKeyId, secret) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" })
  const key = hkdf32(secret, KDF_INFO_ED25519)
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", key, iv)
  cipher.setAAD(Buffer.from(apiKeyId, "utf8"))
  const ciphertext = Buffer.concat([cipher.update(pkcs8), cipher.final()])
  const tag = cipher.getAuthTag()
  const blob = Buffer.concat([iv, ciphertext, tag]).toString("base64")
  return { blob, publicKey }
}

// ── 凭据解析 ─────────────────────────────────────────────────────────────────

test("zcode signing: 凭据必须恰好一个点，且两段都非空", () => {
  assert.deepEqual(parseSigningCredential("abc.def"), { apiKeyId: "abc", apiKeySecret: "def" })
  assert.equal(parseSigningCredential("nodot"), undefined)
  assert.equal(parseSigningCredential("a.b.c"), undefined, "多于一个点不是两段式凭据")
  assert.equal(parseSigningCredential(".secret"), undefined)
  assert.equal(parseSigningCredential("id."), undefined)
  assert.equal(parseSigningCredential(""), undefined)
})

test("zcode signing: 免签路径表与上游一致（zcode-plan / off-peak 不签）", () => {
  assert.equal(isUnsignedChatPath("/api/v1/zcode-plan/anthropic/v1/messages"), true)
  assert.equal(isUnsignedChatPath("/api/v1/zcode-plan/anthropic/v1/messages/"), true)
  assert.equal(isUnsignedChatPath("/api/v1/off-peak/anthropic/v1/messages"), true)
  assert.equal(isUnsignedChatPath("/api/coding/paas/v4/chat/completions"), false)
})

// ── 握手 ─────────────────────────────────────────────────────────────────────

test("zcode signing: 握手签名覆盖 get_sign_key/{id}/{ts}/{nonce}，换行连接", () => {
  const sig = handshakeSignature("secret-1", "key-1", "1700000000000", "nonce-1")
  const expected = createHmac("sha256", hkdf32("secret-1", "getSignKey_hmac"))
    .update("get_sign_key\nkey-1\n1700000000000\nnonce-1", "utf8")
    .digest("base64")
  assert.equal(sig, expected)
  // 换行连字符是硬要求：空格版本必须是另一个值
  const spacey = createHmac("sha256", hkdf32("secret-1", "getSignKey_hmac"))
    .update("get_sign_key key-1 1700000000000 nonce-1", "utf8")
    .digest("base64")
  assert.notEqual(sig, spacey)
})

test("zcode signing: privateCipher 能解回 Ed25519 私钥（salt/info/AAD/tag 全对）", () => {
  const { blob, publicKey } = makePrivateCipher("key-1", "secret-1")
  const priv = decryptSigningPrivateKey("key-1", "secret-1", blob)
  assert.equal(priv.asymmetricKeyType, "ed25519")
  // 解出来的私钥必须与加密时的公钥配对
  const msg = Buffer.from("hello")
  const sig = edSign(null, msg, priv)
  assert.equal(edVerify(null, msg, publicKey, sig), true)
})

test("zcode signing: AAD 不对就解不开（apiKeyId 参与认证）", () => {
  const { blob } = makePrivateCipher("key-1", "secret-1")
  assert.throws(() => decryptSigningPrivateKey("key-2", "secret-1", blob))
})

test("zcode signing: secret 不对就解不开", () => {
  const { blob } = makePrivateCipher("key-1", "secret-1")
  assert.throws(() => decryptSigningPrivateKey("key-1", "secret-2", blob))
})

test("zcode signing: 过短的 cipher 会被拒而不是静默失败", () => {
  assert.throws(() => decryptSigningPrivateKey("k", "s", Buffer.alloc(20).toString("base64")), /太短/)
})

// ── 业务签名 / PoW ───────────────────────────────────────────────────────────

test("zcode signing: 业务签名覆盖 id/ts/版本/session/nonce 五段换行", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  const sig = signBusinessMessage(privateKey, "key-1", "1700000000000", "3.14.0", "sess-1", "nonce-1")
  const expectedMsg = "key-1\n1700000000000\n3.14.0\nsess-1\nnonce-1"
  assert.equal(edVerify(null, Buffer.from(expectedMsg, "utf8"), publicKey, Buffer.from(sig, "base64")), true)
})

test("zcode signing: PoW 解的前 8 bit 为 0，形状是 12B hex + 8 位 hex 计数", () => {
  const pow = createProofOfWork("key-1", "sess-1", "1700000000000")
  assert.match(pow, /^[0-9a-f]{24}[0-9a-f]{8}$/)
  const seed = createHash("sha256").update("key-1\nzcode\nsess-1\n1700000000000", "utf8").digest("hex").slice(0, 32)
  const digest = createHash("sha256").update(`${seed}\n${pow}`, "utf8").digest()
  assert.equal(digest[0], 0, "第一个字节必须为 0（8 bit 前缀）")
})

test("zcode signing: 同一个 session 不同 ts 的 PoW 种子不同", () => {
  const seedFor = (ts) =>
    createHash("sha256").update(`key-1\nzcode\nsess-1\n${ts}`, "utf8").digest("hex").slice(0, 32)
  assert.notEqual(seedFor("1"), seedFor("2"))
})

// ── 401 分类 ─────────────────────────────────────────────────────────────────

test("zcode signing: 只有 401 + VERIFY_* 才算签名拒绝", () => {
  const body = JSON.stringify({ code: 401, msg: VERIFY_SIGNATURE_INVALID })
  assert.equal(isVerifyFailure(401, body), true)
  assert.equal(isVerifyFailure(400, body), false)
  assert.equal(isVerifyFailure(401, JSON.stringify({ msg: "something else" })), false)
  assert.equal(isVerifyFailure(401, JSON.stringify({ error: { message: VERIFY_SIGNATURE_INVALID } })), true)
  assert.equal(isVerifyFailure(401, JSON.stringify({ data: { reason: "VERIFY_APIKEY_EXPIRED" } })), true)
  assert.equal(isVerifyFailure(401, "not json"), false)
})

// ── signRequest：fail-open ───────────────────────────────────────────────────

test("zcode signing: 门禁不可达时 fail-open —— 不加任何签名头，也不抛", async () => {
  _resetSigner()
  const original = globalThis.fetch
  globalThis.fetch = async () => {
    throw new Error("network down")
  }
  try {
    const headers = {}
    const signed = await signRequest(headers, {
      url: "https://api.z.ai/api/coding/paas/v4/chat/completions",
      credential: "key-1.secret-1",
      appVersion: "3.14.0",
      sessionId: "sess-1",
    })
    assert.equal(signed, false)
    assert.equal(headers["X-Client-Sig"], undefined)
  } finally {
    globalThis.fetch = original
  }
})

test("zcode signing: 门禁关 → 不加签名头", async () => {
  _resetSigner()
  const original = globalThis.fetch
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ code: 0, data: { codingPlanSignature: { enable: false } } }), { status: 200 })
  try {
    const headers = {}
    const signed = await signRequest(headers, {
      url: "https://api.z.ai/api/coding/paas/v4/chat/completions",
      credential: "key-1.secret-1",
      appVersion: "3.14.0",
      sessionId: "sess-1",
    })
    assert.equal(signed, false)
    assert.equal(headers["X-Client-Sig"], undefined)
  } finally {
    globalThis.fetch = original
  }
})

test("zcode signing: 门禁开 + 握手成功 → 七头齐全且签名可验", async () => {
  _resetSigner()
  const { blob, publicKey } = makePrivateCipher("key-1", "secret-1")
  const original = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = String(input)
    if (url.includes("/api/v1/agent/configs")) {
      return new Response(JSON.stringify({ code: 0, data: { codingPlanSignature: { enable: true } } }), { status: 200 })
    }
    if (url.includes("/api/paas/c1f3a7e2/v2/client")) {
      return new Response(JSON.stringify({ code: 200, data: { privateCipher: blob } }), { status: 200 })
    }
    throw new Error(`意外请求 ${url}`)
  }
  try {
    const headers = {}
    const signed = await signRequest(headers, {
      url: "https://api.z.ai/api/coding/paas/v4/chat/completions",
      credential: "key-1.secret-1",
      appVersion: "3.14.0",
      sessionId: "sess-1",
      now: 1_700_000_000_000,
    })
    assert.equal(signed, true)
    for (const k of ["X-Client-Ts", "X-Client-Version", "X-Client-Sig", "X-Client-Nonce", "X-App-Id", "X-Client-Pow"]) {
      assert.ok(headers[k], `缺签名头 ${k}`)
    }
    assert.equal(headers["X-App-Id"], "zcode")
    assert.equal(headers["X-Client-Ts"], "1700000000000")

    // 用公钥验一遍业务签名
    const msg = `key-1\n1700000000000\n3.14.0\nsess-1\n${headers["X-Client-Nonce"]}`
    assert.equal(edVerify(null, Buffer.from(msg, "utf8"), publicKey, Buffer.from(headers["X-Client-Sig"], "base64")), true)
  } finally {
    globalThis.fetch = original
  }
})

test("zcode signing: 已带 X-Client-Sig 的请求不重复签名", async () => {
  _resetSigner()
  const original = globalThis.fetch
  globalThis.fetch = async () => {
    throw new Error("不该被调用")
  }
  try {
    const headers = { "X-Client-Sig": "already" }
    const signed = await signRequest(headers, {
      url: "https://api.z.ai/api/coding/paas/v4/chat/completions",
      credential: "key-1.secret-1",
      appVersion: "3.14.0",
      sessionId: "s",
    })
    assert.equal(signed, false)
  } finally {
    globalThis.fetch = original
  }
})

test("zcode signing: 单段凭据跳过签名（无从签起）", async () => {
  _resetSigner()
  const original = globalThis.fetch
  globalThis.fetch = async () => {
    throw new Error("不该被调用")
  }
  try {
    const headers = {}
    const signed = await signRequest(headers, {
      url: "https://api.bigmodel.cn/api/coding/paas/v4/chat/completions",
      credential: "barekey",
      appVersion: "3.14.0",
      sessionId: "s",
    })
    assert.equal(signed, false)
  } finally {
    globalThis.fetch = original
  }
})

test("zcode signing: 门禁负缓存在成功后必须清空（否则一次网络失败永久关闭签名）", async () => {
  _resetSigner()
  const { blob } = makePrivateCipher("key-1", "secret-1")
  const original = globalThis.fetch
  let call = 0
  globalThis.fetch = async (input) => {
    const url = String(input)
    call += 1
    if (url.includes("/api/v1/agent/configs")) {
      // 第一次：网络失败（进入负缓存）；第二次：成功（应清空负缓存并签名）
      if (call === 1) throw new Error("network down")
      return new Response(JSON.stringify({ code: 0, data: { codingPlanSignature: { enable: true } } }), { status: 200 })
    }
    if (url.includes("/api/paas/c1f3a7e2/v2/client")) {
      return new Response(JSON.stringify({ code: 200, data: { privateCipher: blob } }), { status: 200 })
    }
    throw new Error(`意外请求 ${url}`)
  }
  try {
    const now = 1_700_000_000_000
    // 第一次：网络失败 → 不签名，进入 30s 负缓存
    const first = await signRequest({}, {
      url: "https://api.z.ai/api/coding/paas/v4/chat/completions",
      credential: "key-1.secret-1",
      appVersion: "3.14.0",
      sessionId: "sess-1",
      now,
    })
    assert.equal(first, false)

    // 负缓存期内（now+1s）再调：直接返回 false，不探测
    const second = await signRequest({}, {
      url: "https://api.z.ai/api/coding/paas/v4/chat/completions",
      credential: "key-1.secret-1",
      appVersion: "3.14.0",
      sessionId: "sess-1",
      now: now + 1_000,
    })
    assert.equal(second, false)
    const callsAfterNeg = call

    // 负缓存过期后（now+31s）：必须重新探测并成功签名
    const third = await signRequest({}, {
      url: "https://api.z.ai/api/coding/paas/v4/chat/completions",
      credential: "key-1.secret-1",
      appVersion: "3.14.0",
      sessionId: "sess-1",
      now: now + 31_000,
    })
    assert.equal(third, true, "负缓存过期后应重新探测并签名")
    assert.ok(call > callsAfterNeg, "必须真的重新探测了门禁")
  } finally {
    globalThis.fetch = original
  }
})

test("zcode signing: 第二次 VERIFY 拒绝后该凭据永久免签", async () => {
  _resetSigner()
  const url = "https://api.z.ai/api/coding/paas/v4/chat/completions"
  assert.equal(noteVerifyRejection(url, "key-1.secret-1", false), "resign")
  assert.equal(noteVerifyRejection(url, "key-1.secret-1", true), "bypass")

  const original = globalThis.fetch
  globalThis.fetch = async () => {
    throw new Error("bypass 后不该再探门禁")
  }
  try {
    const headers = {}
    const signed = await signRequest(headers, { url, credential: "key-1.secret-1", appVersion: "3.14.0", sessionId: "s" })
    assert.equal(signed, false)
  } finally {
    globalThis.fetch = original
  }
})
