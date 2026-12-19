// auth.checkin —— Trae 的每日签到（CN / SOLO）。
//
// 端点（upstream/constants.go + client.go CheckinStatus/CheckinClaim）：
//   查状态  POST {ugHost}/trae/api/v2/ug/checkin_credits/status
//   签到    POST {ugHost}/trae/api/v2/ug/checkin_credits/claim
//   ugHost = https://api.trae.cn
//
// 两条与官方客户端交叉实证的契约（client.go:553-653）：
//   · 鉴权双方案：Cloud-IDE-JWT 优先，非 9074 失败回退 Bearer 一次。
//   · body 的 req_source 按**客户端谱系**选序（不是用户套餐）：
//       cn（TRAE 谱系）  → {"req_source":1} → {} → {"req_source":2}
//       solo（SOLO 谱系）→ {"req_source":2} → {"req_source":1} → {}
//
// 响应（CheckinStatusResult）：{enable, checked_in, did_checked_in, credits,
//   extra_credits, code, message}。业务码非 0 是错误（9074 = 活动校验拒绝，可识别重试）。
// 到账总额 = credits + extra_credits（基础 + 会员加码）。
//
// Intl（trae.ai）：Go 源的签到走 api.trae.cn（CN 平面），Intl 没有对应的每日签到
//   活动 → 这里返回 inactive，不编造。

import { randomInt } from "node:crypto"
import { variantOf } from "./context.mjs"
import { ugHeaders } from "./headers.mjs"
import { req } from "../../core/http.mjs"
import { parseJson } from "./util.mjs"

const UG_HOST = "https://api.trae.cn"
const EP_STATUS = "/trae/api/v2/ug/checkin_credits/status"
const EP_CLAIM = "/trae/api/v2/ug/checkin_credits/claim"

/**
 * 签到设备号：每次签到尝试都生成全新的 16 位数字串。
 *
 * 源 v0.12.65+（upstream/client.go NewCheckinDeviceID + management.go:725）：
 * 随机 16 位数字串实测可领，登录 deviceId（hex32 或固定值）会被 9074 拒绝；
 * 同一轮 status→claim→回查必须配对同一个 did，但下一次尝试换新号。
 */
export function newCheckinDeviceId() {
  let s = ""
  for (let i = 0; i < 16; i++) s += String(randomInt(0, 10))
  return s
}

/** 一次签到/状态调用（一种 scheme + 一种 body）。 */
async function ugOnce(auth, path, body, scheme, deviceId) {
  const headers = ugHeaders(auth, variantOf(auth))
  // 鉴权方案：ugHeaders 默认 Cloud-IDE-JWT，Bearer 回退时换 scheme（client.go:684-687）
  const token = String(auth?.access ?? auth?.key ?? "")
  headers.authorization = scheme === "Bearer" ? `Bearer ${token}` : `Cloud-IDE-JWT ${token}`
  headers["x-device-id"] = deviceId
  const send = () =>
    req(`${UG_HOST}${path}`, {
      method: "POST",
      headers,
      body,
      timeoutMs: 15_000,
    })
  let res = await send()
  // 源 doJSON：444 是 volc-dcdn 边缘瞬时拒绝，原样重试一次
  if (res.status === 444) res = await send()
  const json = res.json ?? parseJson(res.text)
  return { httpStatus: res.status, json, text: res.text }
}

/** 解析签到/状态响应的业务码与字段。 */
function readCheckin(json) {
  const data = json?.Result ?? json?.result ?? json?.data ?? json ?? {}
  return {
    code: Number(data.code ?? data.Code ?? json?.code ?? 0),
    message: String(data.message ?? data.Message ?? json?.message ?? ""),
    enable: Boolean(data.enable ?? data.Enable),
    checkedIn: Boolean(data.checked_in ?? data.checkedIn),
    didCheckedIn: Boolean(data.did_checked_in ?? data.didCheckedIn),
    credits: Number(data.credits ?? data.Credits ?? 0),
    extraCredits: Number(data.extra_credits ?? data.extraCredits ?? 0),
  }
}

/**
 * 按「body 外层 × scheme 内层」探测（源 client.go:567-569 / CheckinClaim）。
 * 9074（活动校验拒绝）只跳过同一 body 下的 Bearer，换下一个 req_source；
 * 全组合都 9074 时保留 9074（不能被 Bearer 的 1001 覆盖成“登录失败”）。
 * HTTP 非 2xx 或非 JSON 响应按源 doJSON 语义直接作为错误返回，不当作 code=0。
 */
async function ugProbe(auth, path, variant, deviceId) {
  const bodies =
    variant === "solo"
      ? ['{"req_source":2}', '{"req_source":1}', "{}"]
      : ['{"req_source":1}', "{}", '{"req_source":2}']
  const schemes = ["Cloud-IDE-JWT", "Bearer"]

  let lastResult
  for (const body of bodies) {
    for (const scheme of schemes) {
      let res
      try {
        res = await ugOnce(auth, path, body, scheme, deviceId)
      } catch (err) {
        lastResult = { code: -1, message: String(err?.message ?? err), network: true, body, scheme }
        return lastResult
      }
      if (res.httpStatus >= 400 || !res.json) {
        const text = String(res.text ?? "").replace(/\s+/g, " ").trim().slice(0, 160)
        return {
          code: -1,
          message: `HTTP ${res.httpStatus}${text ? `：${text}` : "（空响应）"}`,
          httpStatus: res.httpStatus,
          http: true,
          body,
          scheme,
        }
      }
      const parsed = readCheckin(res.json)
      lastResult = { ...parsed, httpStatus: res.httpStatus, scheme, body }
      // 业务码 0 = 成功；9074 = 活动校验拒绝，换下一个 req_source
      if (parsed.code === 0) return lastResult
      if (parsed.code === 9074) break
    }
  }
  return lastResult ?? { code: -1, message: "所有鉴权方案与 req_source 组合都被拒" }
}

export function checkinHook() {
  return async (getAuth) => {
    const auth = await getAuth()
    let last
    // 2026-12-19 实测：9074「当前参与用户太多」是瞬时的，换新 deviceId 再试可成功；
    // 主账号今天失败是 EPROTO（代理/TLS 瞬断），重试即可。
    // 每轮都铸新的 16 位 deviceId；1001 登录失效等真错误不重试。
    for (let round = 1; round <= 3; round++) {
      last = await runCheckin(auth)
      if (last.outcome === "claimed" || last.outcome === "done" || last.outcome === "inactive") return last
      const msg = String(last.message ?? "")
      const retryable = /9074/.test(msg) || (last.outcome === "failed" && TRANSIENT_CHECKIN.test(msg))
      if (!retryable || round === 3) return last
      await new Promise((r) => setTimeout(r, round === 1 ? 1200 : 2200))
    }
    return last
  }
}

const TRANSIENT_CHECKIN = /EPROTO|ECONNRESET|TLS handshake|socket|timed? ?out|fetch failed|ECONNREFUSED|EAI_AGAIN|ENOTFOUND/i

/** 单轮签到（一次 status → claim → 回查；同一轮内共用同一个设备号）。 */
async function runCheckin(auth) {
      const access = String(auth?.access ?? auth?.key ?? "").trim()
      if (!access) return { outcome: "failed", message: "尚未登录，无法签到" }

      const variant = variantOf(auth)
      // Intl 没有走 api.trae.cn 的每日签到活动（Go 源的签到是 CN 平面），不编造。
      if (variant === "intl") {
        return { outcome: "inactive", message: "Trae Intl（trae.ai）没有每日签到活动" }
      }

      const deviceId = newCheckinDeviceId()

      // ① 查状态：enable && !checked_in && !did_checked_in 才可领
      const status = await ugProbe(auth, EP_STATUS, variant, deviceId)
      if (status.network || status.http) {
        return { outcome: "failed", message: `签到状态查询失败：${status.message}` }
      }
      if (status.code !== 0) {
        return { outcome: "failed", message: `签到状态查询失败（code=${status.code}）：${status.message || "未知错误"}` }
      }

      if (status.checkedIn || status.didCheckedIn) {
        return {
          outcome: "done",
          credit: status.credits + status.extraCredits || undefined,
          message: `今天已签到（本日奖励 ${status.credits + status.extraCredits} credits）`,
        }
      }
      if (!status.enable) {
        return { outcome: "inactive", message: "该账号没有开启每日签到活动" }
      }

      // ② 签到
      const claim = await ugProbe(auth, EP_CLAIM, variant, deviceId)
      if (claim.network || claim.http) {
        return { outcome: "failed", message: `签到请求失败：${claim.message}` }
      }

      if (claim.code === 0) {
        // 成功判定要配合 status 回查（client.go NewCheckinDeviceID 的幂等陷阱）：
        // 任何 device_id 的 claim 都返回 code:0，所以再查一次 status 确认 checked_in。
        const confirm = await ugProbe(auth, EP_STATUS, variant, deviceId)
        const got = (confirm.credits || status.credits) + (confirm.extraCredits || status.extraCredits)
        const reallyChecked = confirm.code === 0 && (confirm.checkedIn || confirm.didCheckedIn)
        return {
          outcome: "claimed",
          credit: got || status.credits + status.extraCredits || undefined,
          message: reallyChecked
            ? `签到成功，+${got} credits（基础 ${confirm.credits || status.credits} + 加码 ${confirm.extraCredits || status.extraCredits}）`
            : `签到请求已接受（code=0），今日奖励 ${got} credits`,
        }
      }

      // 业务软失败：已签（9074 在探测里已换过组合，到这里是真拒）
      if (claim.code === 9074) {
        return { outcome: "failed", message: `签到被活动校验拒绝（9074）：${claim.message || "请稍后再试，或去官方客户端手动签到"}` }
      }

      return { outcome: "failed", message: `签到失败：${claim.message || `code=${claim.code}`}` }
}
