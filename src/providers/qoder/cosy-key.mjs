import { createPublicKey } from "node:crypto"

export const SERVER_PUBKEY_PEM = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDA8iMH5c02LilrsERw9t6Pv5Nc
4k6Pz1EaDicBMpdpxKduSZu5OANqUq8er4GM95omAGIOPOh+Nx0spthYA2BqGz+l
6HRkPJ7S236FZz73In/KVuLnwI8JJ2CbuJap8kvheCCZpmAWpb/cPx/3Vr/J6I17
XcW+ML9FoCI6AOvOzwIDAQAB
-----END PUBLIC KEY-----`

export const SERVER_PUBKEY_USABLE = (() => {
  try {
    const key = createPublicKey(SERVER_PUBKEY_PEM)
    return key.asymmetricKeyType === "rsa" && (key.asymmetricKeyDetails?.modulusLength ?? 0) >= 1024
  } catch {
    return false
  }
})()

export function serverPubKeyPem() {
  const override = String(process.env.MAGPIE_QODER_COSY_PUBKEY ?? "").trim()
  if (!override) return SERVER_PUBKEY_PEM
  const raw = override.replace(/\\n/g, "\n")
  if (raw.includes("-----BEGIN")) return raw
  const chunks = raw.replace(/\s+/g, "").match(/.{1,64}/g) ?? []
  return `-----BEGIN PUBLIC KEY-----\n${chunks.join("\n")}\n-----END PUBLIC KEY-----`
}
