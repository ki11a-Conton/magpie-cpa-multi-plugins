import { randomInt } from "node:crypto"
import { variantOf } from "./context.mjs"
import { ugHeaders } from "./headers.mjs"
import { req } from "../../core/http.mjs"
import { parseJson } from "./util.mjs"

const UG_HOST = "https://api.trae.cn"
const EP_STATUS = "/trae/api/v2/ug/checkin_credits/status"
const EP_CLAIM = "/trae/api/v2/ug/checkin_credits/claim"

export function newCheckinDeviceId() {
  let s = ""
  for (let i = 0; i < 16; i++) s += String(randomInt(0, 10))
  return s
}

async function ugOnce(auth, path, body, scheme, deviceId) {
  const headers = ugHeaders(auth, variantOf(auth))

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

  if (res.status === 444) res = await send()
  const json = res.json ?? parseJson(res.text)
  return { httpStatus: res.status, json, text: res.text }
}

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

async function runCheckin(auth) {
      const access = String(auth?.access ?? auth?.key ?? "").trim()
      if (!access) return { outcome: "failed", message: "尚未登录，无法签到" }

      const variant = variantOf(auth)

      if (variant === "intl") {
        return { outcome: "inactive", message: "Trae Intl（trae.ai）没有每日签到活动" }
      }

      const deviceId = newCheckinDeviceId()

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

      const claim = await ugProbe(auth, EP_CLAIM, variant, deviceId)
      if (claim.network || claim.http) {
        return { outcome: "failed", message: `签到请求失败：${claim.message}` }
      }

      if (claim.code === 0) {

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

      if (claim.code === 9074) {
        return { outcome: "failed", message: `签到被活动校验拒绝（9074）：${claim.message || "请稍后再试，或去官方客户端手动签到"}` }
      }

      return { outcome: "failed", message: `签到失败：${claim.message || `code=${claim.code}`}` }
}
