// Qoder 的 COSY 信封与编解码 —— 不出网。
//
// 这一组锁的是「看起来跑通但上游拒收」的那类错误：字母表、三段重排、键排序、
// md5 覆盖范围、设备身份形状。任何一处错了上游只回一句 403 Signature invalid。

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// ⚠ 测试**不许**碰真实的 ~/.cache/magpie：core 的 cacheRoot() 读这个变量，
//   而多个测试文件在无参 `node --test` 下是并发跑的 —— 共用一份模型快照会互相踩，
//   表现成「别人的测试随机失败」。每个文件一个独立临时目录，进程退出就不管了。
process.env.CPA_MULTI_CACHE_DIR = mkdtempSync(join(tmpdir(), "cpa-multi-qoder-protocol-"))

import test from "node:test"
import assert from "node:assert/strict"
import { createHash, createPublicKey } from "node:crypto"

import {
  qoderEncode,
  qoderDecode,
  sortedCompactJson,
  machineIdentityFor,
  newCosySession,
  cosyBearer,
  cosyHeaders,
  makePkce,
  _internals,
} from "../src/providers/qoder/protocol.mjs"
import { SERVER_PUBKEY_PEM, SERVER_PUBKEY_USABLE, serverPubKeyPem } from "../src/providers/qoder/cosy-key.mjs"

// ── 自定义 base64 ────────────────────────────────────────────────────────────

test("qoder encoding: 字母表是 64 个互不重复的字符，且 pad 是 $", () => {
  const alpha = _internals.CUSTOM_ALPHABET
  assert.equal(alpha.length, 64)
  assert.equal(new Set([...alpha]).size, 64, "字母表不能有重复字符")
  assert.ok(!alpha.includes("="), "标准 pad 不在自定义字母表里")
})

test("qoder encoding: 编解码可逆（含 UTF-8 与各种长度组合）", () => {
  const samples = ["", "{}", "a", "ab", "abc", "abcd", "{\"a\":1}", JSON.stringify({ zh: "中文测试🙂", n: [1, 2, 3] })]
  for (const s of samples) {
    assert.equal(qoderDecode(qoderEncode(s)), s, `roundtrip failed for ${JSON.stringify(s)}`)
  }
})

test("qoder encoding: 长度与标准 base64 一致，字符只来自自定义字母表", () => {
  const plain = JSON.stringify({ model: "qmodel", messages: [{ role: "user", content: "你好" }] })
  const wire = qoderEncode(plain)
  assert.equal(wire.length, Buffer.from(plain, "utf8").toString("base64").length)
  const allowed = new Set([..._internals.CUSTOM_ALPHABET, "$"])
  for (const c of wire) assert.ok(allowed.has(c), `意外字符 ${c}`)
})

test("qoder encoding: 三段重排与 encoding.go 的公式一致（std[n-a:]+std[a:n-a]+std[:a]）", () => {
  // 用一条已知串直接对照公式实现
  const std = "ABCDEFGHIJ"
  const n = std.length
  const a = Math.floor(n / 3)
  const expected = std.slice(n - a) + std.slice(a, n - a) + std.slice(0, a)
  assert.equal(_internals.swapThirds(std), expected)
  // 长度 <3 时 a=0，原样返回
  assert.equal(_internals.swapThirds("AB"), "AB")
  assert.equal(_internals.swapThirds(""), "")
})

// ── 键排序 JSON ──────────────────────────────────────────────────────────────

test("qoder signing: 排序 JSON 按 key 升序且紧凑（md5 覆盖字节，顺序即签名）", () => {
  assert.equal(sortedCompactJson({ b: "2", a: "1" }), '{"a":"1","b":"2"}')
  assert.equal(sortedCompactJson({ z: "", A: "x" }), '{"A":"x","z":""}')
  assert.equal(sortedCompactJson({}), "{}")
})

// ── 设备身份 ─────────────────────────────────────────────────────────────────

test("qoder identity: 同一 uid 恒定、不同 uid 不同（per-account 隔离）", () => {
  const a = machineIdentityFor("user-a")
  const b = machineIdentityFor("user-a")
  const c = machineIdentityFor("user-b")
  assert.deepEqual(a, b)
  assert.notEqual(a.machineId, c.machineId)
  assert.notEqual(a.machineToken, c.machineToken)
})

test("qoder identity: machineToken 是 88 字符、以 P1gA 开头（官方桥形状）", () => {
  const { machineToken } = machineIdentityFor("user-a")
  assert.equal(machineToken.length, 88)
  assert.ok(machineToken.startsWith("P1gA"), "3f 58 00 的 base64 前缀恒为 P1gA")
})

test("qoder identity: machinetype 含 91 标记、machinecode 含 00 标记，各 18 位十六进制", () => {
  const id = machineIdentityFor("user-a")
  assert.match(id.machineType, /^[0-9a-f]{8}91[0-9a-f]{8}$/)
  assert.match(id.machineCode, /^[0-9a-f]{8}00[0-9a-f]{8}$/)
  assert.equal(id.machineOS, "x86_64_win32")
})

test("qoder identity: 主机名是 DESKTOP-XXXXXXX 形状，且不看容器 id", () => {
  const one = machineIdentityFor("u1", { hostname: "my-container-7f3a" })
  const two = machineIdentityFor("u1", { hostname: "my-container-7f3a" })
  assert.match(one.machineHostname, /^DESKTOP-[A-Z0-9]{7}$/)
  assert.equal(one.machineHostname, two.machineHostname)
  // 已经是官方形状就照用
  assert.equal(machineIdentityFor("u1", { hostname: "desktop-ab12cd3" }).machineHostname, "DESKTOP-AB12CD3")
})

// ── COSY 会话 / 签名 ─────────────────────────────────────────────────────────

test("qoder signing: info 是 AES-CBC 加密的、键已排序的身份 JSON，且能被 tempKey 解回", async () => {
  const { createDecipheriv } = await import("node:crypto")
  const session = newCosySession({
    uid: "u-1",
    name: "阿伟",
    security_oauth_token: "dt-abc",
    refresh_token: "drt-xyz",
    user_type: "personal_standard",
  })
  assert.equal(session.tempKey.length, 16, "AES-128 的 key 是 16 ASCII 字节")
  const decipher = createDecipheriv("aes-128-cbc", Buffer.from(session.tempKey), Buffer.from(session.tempKey))
  const plain = Buffer.concat([decipher.update(Buffer.from(session.info, "base64")), decipher.final()]).toString("utf8")
  const parsed = JSON.parse(plain)
  assert.equal(parsed.uid, "u-1")
  assert.equal(parsed.name, "阿伟")
  assert.equal(parsed.security_oauth_token, "dt-abc")
  // 键必须按字典序（md5 覆盖字节）
  assert.deepEqual(Object.keys(parsed), [...Object.keys(parsed)].sort())
  // cosyKey 是 base64 的 RSA 密文，1024 位 → 128 字节
  assert.equal(Buffer.from(session.cosyKey, "base64").length, 128)
})

test("qoder signing: Authorization 的 md5 覆盖 payloadB64/cosyKey/date/body/pathSig", () => {
  const session = newCosySession({ uid: "u-1", security_oauth_token: "dt-abc" })
  const body = "WIREBODY"
  const url = "https://gateway.qoder.com.cn/algo/api/v2/service/pro/sse/agent_chat_generation?Encode=1"
  const { payloadB64, date, bearer, pathSig } = cosyBearer(session, body, url, 1_700_000_000)

  // pathSig 去掉 /algo 前缀
  assert.equal(pathSig, "/api/v2/service/pro/sse/agent_chat_generation")
  // 独立重算签名
  const expected = createHash("md5")
    .update(`${payloadB64}\n${session.cosyKey}\n${date}\n${body}\n${pathSig}`, "utf8")
    .digest("hex")
  assert.equal(bearer, `Bearer COSY.${payloadB64}.${expected}`)
  assert.equal(date, "1700000000")
  // payload 里的键也是排序的
  const payload = JSON.parse(Buffer.from(payloadB64, "base64").toString("utf8"))
  assert.deepEqual(Object.keys(payload), ["cosyVersion", "ideVersion", "info", "requestId", "version"])
  assert.equal(payload.version, "v1")
  assert.equal(payload.cosyVersion, "0.6.9")
})

test("qoder signing: 头发出的 16 个 Cosy/固定头，sse 时多一个 cache-control，带 modelKey 时多两个 x-model-*", () => {
  const session = newCosySession({ uid: "u-1", security_oauth_token: "dt-abc" })
  const url = "https://gateway.qoder.com.cn/algo/api/v2/x?Encode=1"
  const plain = cosyHeaders(session, { uid: "u-1", body: "", url, sse: false })
  assert.equal(plain["cosy-data-policy"], "AGREE")
  assert.equal(plain["cosy-clienttype"], "5")
  assert.equal(plain["cosy-version"], "0.6.9")
  assert.equal(plain.accept, "application/json")
  assert.equal(plain["cache-control"], undefined)

  const sse = cosyHeaders(session, { uid: "u-1", body: "", url, sse: true, modelKey: "qmodel" })
  assert.equal(sse["cache-control"], "no-cache")
  assert.equal(sse.accept, "text/event-stream")
  assert.equal(sse["x-model-key"], "qmodel")
  assert.equal(sse["x-model-source"], "system")
  assert.equal(sse["cosy-user"], "u-1")
})

test("qoder signing: cosyHeaders 必须携带 cosyBearer 算出的完整 md5，而不是 undefined", () => {
  const session = newCosySession({ uid: "u-1", security_oauth_token: "dt-abc" })
  const body = "WIREBODY"
  const url = "https://gateway.qoder.com.cn/algo/api/v2/model/list?Encode=1"
  const headers = cosyHeaders(session, { uid: "u-1", body, url, sse: false })
  const parts = String(headers.authorization).split(".")
  assert.equal(parts.length, 3)
  assert.match(parts[2], /^[0-9a-f]{32}$/)
  const expected = createHash("md5")
    .update(`${parts[1]}\n${session.cosyKey}\n${headers["cosy-date"]}\n${body}\n/api/v2/model/list`, "utf8")
    .digest("hex")
  assert.equal(parts[2], expected)
})

test("qoder signing: PKCE verifier 64 位、challenge 是它的 sha256 base64url", () => {
  const { verifier, challenge } = makePkce()
  assert.equal(verifier.length, 64)
  assert.match(verifier, /^[A-Za-z0-9\-._~]{64}$/)
  assert.equal(challenge, createHash("sha256").update(verifier, "utf8").digest("base64url"))
})

// ── RSA 公钥 ─────────────────────────────────────────────────────────────────

test("qoder pubkey: 内置公钥可解析为 1024 位 RSA，能包裹 16 字节会话密钥", () => {
  assert.equal(SERVER_PUBKEY_USABLE, true, "cosy-key.mjs 的公钥必须可解析（否则每个请求都签不出来）")
  const key = createPublicKey(SERVER_PUBKEY_PEM)
  assert.equal(key.asymmetricKeyType, "rsa")
  assert.equal(key.asymmetricKeyDetails.modulusLength, 1024)
})

test("qoder pubkey: 环境变量可以覆盖（PEM 或裸 base64 DER 都认）", () => {
  const original = SERVER_PUBKEY_PEM
  const body = original.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "")
  try {
    process.env.MAGPIE_QODER_COSY_PUBKEY = body // 裸 base64
    assert.equal(serverPubKeyPem(), original.trim())
    process.env.MAGPIE_QODER_COSY_PUBKEY = original.replace(/\n/g, "\\n") // 转义换行的 PEM
    assert.equal(serverPubKeyPem().trim(), original.trim())
  } finally {
    delete process.env.MAGPIE_QODER_COSY_PUBKEY
  }
})
