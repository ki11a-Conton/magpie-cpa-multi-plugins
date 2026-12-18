// Qoder 的 COSY 信封用这把 RSA-1024 公钥包裹每次会话的 AES-128 密钥。
//
// 来源：upstream/cpa-multi-plugins/plugins/qoder/sign.go 的 `serverPubKeyPEM`
// （官方桌面客户端 main.js 内嵌的同一把钥匙；社区包
// @magpie-community/opencode-qoder-auth 用的也是它）。
//
// ⚠ 这把公钥的**字节**决定上游能否解开 `Cosy-Key` 头：改一个字符就是 403
// "Signature invalid"。它不是机密（公钥本来就公开），但绝不能手改。
//
// ⚠ 单独成文件的理由：它是整个 provider 里唯一的魔法常量。混进 protocol.mjs
// 会让那个文件看起来像个没有来历的硬编码表。

import { createPublicKey } from "node:crypto"

/** SPKI PEM，与 Go 源码逐字节一致。 */
export const SERVER_PUBKEY_PEM = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDA8iMH5c02LilrsERw9t6Pv5Nc
4k6Pz1EaDicBMpdpxKduSZu5OANqUq8er4GM95omAGIOPOh+Nx0spthYA2BqGz+l
6HRkPJ7S236FZz73In/KVuLnwI8JJ2CbuJap8kvheCCZpmAWpb/cPx/3Vr/J6I17
XcW+ML9FoCI6AOvOzwIDAQAB
-----END PUBLIC KEY-----`

/**
 * 运行期自检：这把钥匙能不能解析成 RSA 公钥。
 *
 * 为什么要查：PEM 被误编辑（换行丢失、字符被替换）时 `publicEncrypt` 抛的错
 * 埋在请求路径里，表现是「登录成功但一发消息就 500」，看不出根因。这里在
 * 模块加载时就把结论算出来，让 protocol.mjs 能给出可执行的报错。
 *
 * ⚠ 不能用顶层 throw：`node scripts/check.mjs` 会 import 全部 provider，
 * 一个坏常量不该让整包 import 失败。
 */
export const SERVER_PUBKEY_USABLE = (() => {
  try {
    const key = createPublicKey(SERVER_PUBKEY_PEM)
    return key.asymmetricKeyType === "rsa" && (key.asymmetricKeyDetails?.modulusLength ?? 0) >= 1024
  } catch {
    return false
  }
})()

/**
 * 允许运维用环境变量换一把钥匙（官方客户端换钥、或我们的常量过时）。
 * 接受 PEM，也接受裸 base64 DER。
 */
export function serverPubKeyPem() {
  const override = String(process.env.MAGPIE_QODER_COSY_PUBKEY ?? "").trim()
  if (!override) return SERVER_PUBKEY_PEM
  const raw = override.replace(/\\n/g, "\n")
  if (raw.includes("-----BEGIN")) return raw
  const chunks = raw.replace(/\s+/g, "").match(/.{1,64}/g) ?? []
  return `-----BEGIN PUBLIC KEY-----\n${chunks.join("\n")}\n-----END PUBLIC KEY-----`
}
