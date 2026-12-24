import { createHash } from "node:crypto"
import { join } from "node:path"

import { cacheDir, readJson, writeJsonAtomic } from "../../core/store.mjs"

const CN_DEVICE_RE = /^\d{15}$/
const CN_MACHINE_RE = /^[0-9a-f]{64}$/i

const INTL_DEVICE_RE = /^\d{19}$/
const INTL_MACHINE_RE = /^[0-9a-f]{32}$/i

export function deviceShapeOk(variant, deviceId, machineId) {
  const d = String(deviceId ?? "")
  const m = String(machineId ?? "")
  if (variant === "intl") return INTL_DEVICE_RE.test(d) && INTL_MACHINE_RE.test(m)
  return CN_DEVICE_RE.test(d) && CN_MACHINE_RE.test(m)
}

export function deriveCnDevice(seed) {
  const base = `trae-cn-device:${String(seed ?? "").trim()}`
  let digest = Buffer.from(base, "utf8")
  let hex = ""
  while (hex.length < 64) {
    digest = createHash("sha512").update(digest).digest()
    hex += digest.toString("hex")
  }
  hex = hex.slice(0, 64)

  const digits = (BigInt(`0x${hex.slice(0, 15)}`) % 10n ** 15n).toString().padStart(15, "0")
  return { deviceId: digits, machineId: hex }
}

export function deviceKeyOf(auth) {
  const meta = auth?.metadata ?? {}
  const uid = String(meta.uid ?? "").trim() || String(auth?.accountId ?? "").trim()
  if (!uid) return ""
  return createHash("sha256").update(`trae|${uid}`).digest("hex").slice(0, 16)
}

function deviceFile(auth) {
  const key = deviceKeyOf(auth)
  if (!key) return ""
  return join(cacheDir("trae-device"), `${key}.json`)
}

export function rememberedDevice(auth) {
  const file = deviceFile(auth)
  if (!file) return undefined
  const raw = readJson(file)
  if (!raw || typeof raw !== "object") return undefined
  const blocked = raw.blocked === true
  const deviceId = String(raw.deviceId ?? "")
  const machineId = String(raw.machineId ?? "")

  if (!deviceId || !machineId) {
    return blocked ? { deviceId: "", machineId: "", blocked: true, at: Number(raw.at ?? 0) } : undefined
  }
  return { deviceId, machineId, blocked, at: Number(raw.at ?? 0) }
}

export function rememberDevice(auth, device) {
  const file = deviceFile(auth)
  if (!file) return
  try {
    writeJsonAtomic(file, {
      deviceId: String(device?.deviceId ?? ""),
      machineId: String(device?.machineId ?? ""),
      blocked: false,
      at: Date.now(),
    })
  } catch {

  }
}

export function blockDerivedDevice(auth) {
  const file = deviceFile(auth)
  if (!file) return
  try {
    const prev = readJson(file) ?? {}
    writeJsonAtomic(file, {
      deviceId: String(prev.deviceId ?? ""),
      machineId: String(prev.machineId ?? ""),
      blocked: true,
      at: Date.now(),
    })
  } catch {

  }
}

export function deviceForChat(auth, variant) {
  const meta = auth?.metadata ?? {}
  const stored = {
    deviceId: String(meta.deviceId ?? ""),
    machineId: String(meta.machineId ?? ""),
    repaired: false,
  }
  const remembered = rememberedDevice(auth)
  if (remembered && !remembered.blocked && deviceShapeOk(variant, remembered.deviceId, remembered.machineId)) {
    return { deviceId: remembered.deviceId, machineId: remembered.machineId, repaired: true }
  }
  return stored
}

export function repairCandidate(auth, variant) {
  if (variant === "intl") return undefined
  const remembered = rememberedDevice(auth)
  if (remembered?.blocked) return undefined
  const current = deviceForChat(auth, variant)
  const derived = deriveCnDevice(auth?.metadata?.uid || auth?.accountId || auth?.access)
  if (derived.deviceId === current.deviceId && derived.machineId === current.machineId) return undefined
  return derived
}
