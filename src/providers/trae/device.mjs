// Trae CN 设备身份的形状与「4011 设备修复」。
//
// 为什么需要这个文件（2026-12-18 实测）：
//
//   Trae CN 的模型服务（llm_utils_chat）对 `x-device-id` / `x-machine-id` 的**形状**
//   有要求：device_id 是 15 位纯数字、machine_id 是 64 位 hex（社区 trae 插件
//   0.2.71 起改用这个形状，依据是客户端 device service 的注册格式）。旧形状
//   （16 位数字 + UUID/32 位 hex）会被模型服务答 **流内 code 4011
//   「exceeded the rate limit」，而同一账号在官方 App 里是正常的**。
//
//   本插件历史版本正是 16 位数字 + UUID 形状，所以部分账号长期显示限流。
//   实测（同一账号、同一请求，隔 2 秒）：
//     存储设备 16d/36c → 4011；派生设备 15d/64c → 200 event:metadata
//   6 个「一直限流」的账号里有 2 个用 15/64 立刻恢复。
//
// 现存账号的 metadata 里已经写死了旧形状，而**重登会换掉 token 绑定的设备**，
// 不该为了这个强制用户重登。所以这里做两件事：
//
//   1. 新登录直接用 15/64（util.mjs 的 newDeviceId / newMachineId）；
//   2. 老账号在 4011 时，用「按 uid 稳定派生」的 15/64 设备重试一次；
//      成功就把这套设备记到磁盘，后续聊天都用它（community 的 same-account
//      device repair 语义；派生是确定性的，进程重启也不会漂移）。
//
// 反例也要记住：派生设备被答 1001（token 与设备不匹配）或再次 4011 时，
// 该账号不再尝试派生设备，避免每次都多打一次上游。

import { createHash } from "node:crypto"
import { join } from "node:path"

import { cacheDir, readJson, writeJsonAtomic } from "../../core/store.mjs"

/** CN/SOLO：15 位数字 + 64 hex。 */
const CN_DEVICE_RE = /^\d{15}$/
const CN_MACHINE_RE = /^[0-9a-f]{64}$/i
/** Intl：19 位数字 + 32 hex（社区实测的另一套形状，保持不变）。 */
const INTL_DEVICE_RE = /^\d{19}$/
const INTL_MACHINE_RE = /^[0-9a-f]{32}$/i

/**
 * 这套设备形状是否符合该谱系的要求。
 * @param {string} variant cn | solo | intl
 * @param {string} deviceId
 * @param {string} machineId
 */
export function deviceShapeOk(variant, deviceId, machineId) {
  const d = String(deviceId ?? "")
  const m = String(machineId ?? "")
  if (variant === "intl") return INTL_DEVICE_RE.test(d) && INTL_MACHINE_RE.test(m)
  return CN_DEVICE_RE.test(d) && CN_MACHINE_RE.test(m)
}

/**
 * 按种子稳定派生一套 15/64 的 CN 设备身份（同一 seed 永远同一结果）。
 * @param {string} seed 账号 uid（拿不到就退回 accountId）
 */
export function deriveCnDevice(seed) {
  const base = `trae-cn-device:${String(seed ?? "").trim()}`
  let digest = Buffer.from(base, "utf8")
  let hex = ""
  while (hex.length < 64) {
    digest = createHash("sha512").update(digest).digest()
    hex += digest.toString("hex")
  }
  hex = hex.slice(0, 64)
  // 15 位数字：取前 15 个 hex 位转十进制再截 15 位，保证稳定且首位非 0 无关紧要
  const digits = (BigInt(`0x${hex.slice(0, 15)}`) % 10n ** 15n).toString().padStart(15, "0")
  return { deviceId: digits, machineId: hex }
}

/** 账号在磁盘上的键（uid 优先；不含 token，避免凭据落进缓存文件名）。 */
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

/**
 * 读账号记住的设备偏好。
 * @returns {{deviceId: string, machineId: string, blocked: boolean, at: number} | undefined}
 */
export function rememberedDevice(auth) {
  const file = deviceFile(auth)
  if (!file) return undefined
  const raw = readJson(file)
  if (!raw || typeof raw !== "object") return undefined
  const blocked = raw.blocked === true
  const deviceId = String(raw.deviceId ?? "")
  const machineId = String(raw.machineId ?? "")
  // blocked 标记即使没有设备也算数：它表示「这个账号的派生设备也不行」
  if (!deviceId || !machineId) {
    return blocked ? { deviceId: "", machineId: "", blocked: true, at: Number(raw.at ?? 0) } : undefined
  }
  return { deviceId, machineId, blocked, at: Number(raw.at ?? 0) }
}

/** 记住一套可用设备（blocked=false）。写盘失败不影响请求。 */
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
    /* 缓存写不进去不该让聊天失败 */
  }
}

/** 记住「该账号的派生设备也不行」——之后不再尝试。 */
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
    /* ignore */
  }
}

/**
 * 决定这次聊天用哪套设备。
 *
 * - 记住过可用设备 → 用它（这是修复后的形状）
 * - 否则用凭证里的设备（可能是历史 16/32 形状）
 *
 * @returns {{deviceId: string, machineId: string, repaired: boolean}}
 */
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

/**
 * 4011 时该试哪套替代设备？不可用就返回 undefined（不要多打上游）。
 * @returns {{deviceId: string, machineId: string} | undefined}
 */
export function repairCandidate(auth, variant) {
  if (variant === "intl") return undefined // Intl 的形状本来就是 19/32，没有这条修复
  const remembered = rememberedDevice(auth)
  if (remembered?.blocked) return undefined
  const current = deviceForChat(auth, variant)
  const derived = deriveCnDevice(auth?.metadata?.uid || auth?.accountId || auth?.access)
  if (derived.deviceId === current.deviceId && derived.machineId === current.machineId) return undefined
  return derived
}

export const _internals = { CN_DEVICE_RE, CN_MACHINE_RE, deviceFile }