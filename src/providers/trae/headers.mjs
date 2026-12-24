import { randomBytes } from "node:crypto"

import { CN, INTL } from "./context.mjs"

const CLIENT_UA = `Trae/${CN.ideVersion}`

export function newRequestId() {
  const b = randomBytes(16)
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const h = b.toString("hex")
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
}

export function ttTraceId(requestId) {
  return `00-${randomBytes(16).toString("hex")}-${requestId.replace(/-/g, "").slice(0, 16)}-01`
}

export function soloHeaders(auth, opts = {}) {
  const meta = auth?.metadata ?? {}
  const token = String(auth?.access ?? auth?.key ?? "")

  const h = {
    "content-type": "application/json",
    accept: opts.stream === false ? "application/json" : "text/event-stream",
    "user-agent": CLIENT_UA,
    authorization: `Cloud-IDE-JWT ${token}`,
    "x-cloudide-token": token,
    "x-ide-token": token,
    "x-app-id": CN.appId,
    "x-app-version": "default",
    "x-ide-version": CN.ideVersion,
    "x-ide-version-code": CN.ideVersionCode,
    "x-app-version-code": CN.ideVersionCode,
    "x-ide-version-type": "stable",
    "x-device-type": "windows",
    "x-os-version": CN.osVersion,
    "x-device-brand": CN.deviceBrand,
    "request-traffic-type": "prod",
  }
  const uid = String(meta.uid ?? "")
  if (uid) h["x-uid"] = uid
  const machineId = String(opts.device?.machineId ?? meta.machineId ?? "")
  if (machineId) h["x-machine-id"] = machineId
  const deviceId = String(opts.device?.deviceId ?? meta.deviceId ?? "")
  if (deviceId) h["x-device-id"] = deviceId
  return h
}

export function ugHeaders(auth, variant) {
  const meta = auth?.metadata ?? {}
  const rid = newRequestId()

  const h = {
    "content-type": "application/json",
    accept: "*/*",
    "user-agent": `VSCode 1.107.1 (${variant === "solo" ? "TRAE SOLO CN" : variant === "intl" ? "TRAE" : "TRAE CN"})`,
    "x-user-region": "CN",
    "accept-language": "zh-CN",
    "package-type": variant === "intl" ? "stable" : "stable_cn",
    "x-lgw-req-sdk-type": "3",
    "x-market-client-id": "VSCode 1.107.1",
    "x-device-brand": CN.deviceBrand,
    "x-device-type": "windows",
    "x-os-version": CN.osVersion,
    "app-version": CN.ugIdeVersion,
    "x-request-id": rid,
    "x-tt-trace-id": ttTraceId(rid),
    "sec-fetch-dest": "empty",
    "sec-fetch-mode": "no-cors",
    "sec-fetch-site": "none",
    authorization: `Cloud-IDE-JWT ${String(auth?.access ?? auth?.key ?? "")}`,
  }
  const deviceId = String(meta.deviceId ?? "")
  if (deviceId) h["x-device-id"] = deviceId
  return h
}

export function intlHeaders(auth) {
  const meta = auth?.metadata ?? {}
  const origin = String(meta.webOrigin ?? INTL.webOrigin).replace(/\/+$/, "")

  const h = {
    authorization: `Cloud-IDE-JWT ${String(auth?.access ?? auth?.key ?? "")}`,
    "content-type": "application/json",
    "x-trae-client-type": "web",
    "x-preferenced-language": "en",
    "x-user-region": String(meta.region ?? "US"),
    origin,
    referer: `${origin}/`,
    "user-agent":
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36",
  }
  return h
}

export function oauthHeaders(ua = CLIENT_UA) {
  return { "content-type": "application/json", accept: "application/json", "user-agent": ua }
}

export function intlPayHeaders(auth) {
  const meta = auth?.metadata ?? {}

  const h = {
    "content-type": "application/json",
    accept: "*/*",
    "user-agent": INTL.payUA,
    authorization: `Cloud-IDE-JWT ${String(auth?.access ?? auth?.key ?? "")}`,
  }
  const region = String(meta.region ?? "").trim()
  if (region) h["x-user-region"] = region
  const deviceId = String(meta.deviceId ?? "").trim()
  if (deviceId) h["x-device-id"] = deviceId
  return h
}