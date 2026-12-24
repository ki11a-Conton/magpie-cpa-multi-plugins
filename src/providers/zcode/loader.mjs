import { classifyStatus, modelError, signInExpired, upstreamError } from "../../core/errors.mjs"
import { baseFor, PROVIDER_NAME } from "./context.mjs"
import { identityConfig, llmIdentityHeaders, traceHeaders, withSdkUserAgent } from "./identity.mjs"
import { isVerifyFailure, noteVerifyRejection, signRequest } from "./signing.mjs"
import { startPlanChat, startPlanEligible } from "./startplan.mjs"
import { normalizeRoles } from "./roles.mjs"
import { scrubPromptObject } from "./sanitize.mjs"
import { acquireAccountSlot, AccountBusy } from "./concurrency.mjs"
import { classifyGateAck } from "./gate.mjs"

const INBOUND_SIGNING_HEADERS = [
  "x-client-ts",
  "x-client-version",
  "x-client-sig",
  "x-session-id",
  "x-client-nonce",
  "x-app-id",
  "x-client-pow",
  "x-client-sign-verified",
]

const BIZ = {

  1261: { kind: "model", note: "上下文超限" },

  1006: { kind: "signIn", note: "鉴权失败" },

  1005: { kind: "model", note: "额度用尽" },

  1312: { kind: "retry", note: "上游过载" },
  1302: { kind: "retry", note: "限流" },
  1303: { kind: "retry", note: "限流" },
  1305: { kind: "retry", note: "限流" },

  1304: { kind: "busy", note: "限流" },
  1308: { kind: "busy", note: "限流" },
  1310: { kind: "busy", note: "限流" },
  1313: { kind: "busy", note: "限流" },
  3008: { kind: "busy", note: "限流" },
  3009: { kind: "busy", note: "限流" },
  3010: { kind: "busy", note: "限流" },

  3007: { kind: "guard", note: "安全校验（需人机验证，插件不做验证码）" },

  3001: { kind: "model", note: "参数错误" },
  3005: { kind: "model", note: "参数错误" },
  3006: { kind: "model", note: "参数错误" },
  3012: { kind: "signIn", note: "需要重新登录" },
}

export function businessCodeOf(text) {
  try {
    const j = JSON.parse(String(text ?? ""))
    const candidates = [j?.error?.code, j?.code, j?.error?.biz_code, j?.biz_code]
    for (const c of candidates) {
      if (c === undefined || c === null) continue
      const n = Number(c)
      if (Number.isFinite(n) && n > 0) return n
    }
  } catch {

  }
  return 0
}

export function errorResponse(status, text) {
  const message = String(text ?? "").slice(0, 500) || `上游返回 HTTP ${status}`
  const code = businessCodeOf(text)
  const hit = code ? BIZ[code] : undefined

  if (
    (status === 429 || status === 402 || status === 400) &&
    /1113|resource package|insufficient balance/i.test(message)
  ) {
    return modelError(403, "zcode_no_resource_package", `${PROVIDER_NAME}：这个模型没有可用资源包。${message}`)
  }

  if (hit) {
    if (hit.kind === "signIn") throw signInExpired(`${PROVIDER_NAME}：${hit.note}，请重新登录`)
    if (hit.kind === "retry" || hit.kind === "busy") {
      return upstreamError(status || 503, `zcode_${code}`, `${hit.note}：${message}`)
    }
    if (hit.kind === "guard") {
      return upstreamError(status || 403, "zcode_security_check", `${hit.note}：${message}`)
    }
    return modelError(status === 404 ? 404 : 403, `zcode_${code}`, `${hit.note}：${message}`)
  }

  const cls = classifyStatus(status, message)
  if (status === 401 && !cls.modelLevel) throw signInExpired(`${PROVIDER_NAME} 登录已失效，请重新登录`)
  if (status === 429) return upstreamError(429, "zcode_rate_limited", message)
  if (status >= 500) return upstreamError(status, "zcode_upstream_error", message)
  if (cls.modelLevel) return modelError(status, "zcode_model_unavailable", message)

  return modelError(403, "zcode_request_rejected", message)
}

function headerObject(headers) {
  if (!headers) return {}
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    return Object.fromEntries(headers.entries())
  }
  if (Array.isArray(headers)) return Object.fromEntries(headers)
  return { ...headers }
}

export function loaderHook() {
  return async (getAuth) => {
    const auth = await getAuth()
    if (!auth?.access) return {}

    const base = baseFor(auth)
    const appVersion = identityConfig().appVersion
    const projectTokenMode = auth?.metadata?.credentialMode === "project-token"

    return {
      baseURL: base,

      apiKey: String(auth.access),
      fetch: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url
        let pathname = ""
        try {
          pathname = new URL(String(url)).pathname
        } catch {
          pathname = String(url ?? "")
        }

        if (!/\/chat\/completions$/.test(pathname)) return globalThis.fetch(input, init)

        const slot = await acquireAccountSlot(auth)
        if (!slot.ok) throw new AccountBusy()

        const prepared = prepareRequestBody(init?.body)

        const headers = headerObject(init?.headers)
        for (const k of Object.keys(headers)) {
          if (INBOUND_SIGNING_HEADERS.includes(k.toLowerCase())) delete headers[k]
        }

        Object.assign(headers, llmIdentityHeaders(identityConfig()), traceHeaders())
        headers.authorization = `Bearer ${String(auth.access)}`
        if (!headers["content-type"]) headers["content-type"] = "application/json"
        withSdkUserAgent(headers)

        const requestInit = { ...init, method: init?.method ?? "POST", headers, body: prepared.body }

        if (!projectTokenMode) {
          await signRequest(headers, {
            url: String(url),
            credential: String(auth.access),
            appVersion,
            sessionId: headers["x-session-id"],
          })
        }

        let slotReleased = false
        const releaseOnce = () => {
          if (slotReleased) return
          slotReleased = true
          slot.release()
        }

        try {

          let requestedModel = ""
          try {
            const pj = JSON.parse(
              typeof prepared.body === "string" ? prepared.body : Buffer.from(prepared.body ?? "").toString("utf8"),
            )
            requestedModel = String(pj?.model ?? "").trim()
          } catch {
            requestedModel = ""
          }
          if (requestedModel) {
            let eligible
            try {
              eligible = await startPlanEligible(auth, requestedModel)
            } catch {
              eligible = undefined
            }

            if (eligible !== false) {
              try {
                const sp = await startPlanChat(auth, prepared.body, { signal: init?.signal })
                if (sp.response?.ok) {
                  releaseOnce()
                  return sp.response
                }
                if (eligible === true) {
                  releaseOnce()
                  return errorResponse(sp.response?.status ?? 502, sp.errorText ?? "")
                }

              } catch (err) {
                if (eligible === true) {
                  releaseOnce()
                  throw err
                }

              }
            }
          }

          let response = await globalThis.fetch(input, requestInit)

          if (!projectTokenMode && response.status === 401 && canResend(prepared.body)) {
            const first = await response.clone().text().catch(() => "")
            if (isVerifyFailure(response.status, first)) {
              noteVerifyRejection(String(url), String(auth.access), false)
              const retryHeaders = withoutSigningHeaders(headers)
              await signRequest(retryHeaders, {
                url: String(url),
                credential: String(auth.access),
                appVersion,
                sessionId: retryHeaders["x-session-id"],
              })
              response = await globalThis.fetch(input, { ...requestInit, headers: retryHeaders })
              if (!projectTokenMode && response.status === 401 && canResend(prepared.body)) {
                const second = await response.clone().text().catch(() => "")
                if (isVerifyFailure(response.status, second)) {
                  noteVerifyRejection(String(url), String(auth.access), true)
                  const bare = withoutSigningHeaders(headers)
                  response = await globalThis.fetch(input, { ...requestInit, headers: bare })
                }
              }
            }
          }

          if (response.ok) {

            const gate = await classifyGateAck(response)
            if (gate) {
              releaseOnce()
              if (gate.kind === "reject") {

                return errorResponse(response.status, gate.raw)
              }

              return upstreamError(
                response.status,
                "zcode_empty_gate_ack",
                `${PROVIDER_NAME} 网关返回空确认包（code=0 且无内容）：客户端版本过旧，请把 identity_version 升到官方当前版（当前 ${appVersion}）— ${gate.raw}`,
              )
            }

            releaseOnce()
            return response
          }

          const text = await response.text()
          return errorResponse(response.status, text)
        } catch (err) {
          releaseOnce()
          throw err
        } finally {
          releaseOnce()
        }
      },
    }
  }
}

function withoutSigningHeaders(headers) {
  const out = { ...headers }
  for (const k of Object.keys(out)) {
    const lower = k.toLowerCase()
    if (lower !== "x-session-id" && INBOUND_SIGNING_HEADERS.includes(lower)) delete out[k]
  }
  return out
}

function prepareRequestBody(body) {
  if (typeof body !== "string" && !(body instanceof Uint8Array)) return { body, changed: false }
  const isBytes = body instanceof Uint8Array
  const text = isBytes ? Buffer.from(body).toString("utf8") : body

  let json
  try {
    json = JSON.parse(text)
  } catch {
    return { body, changed: false }
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) return { body, changed: false }

  const scrubbed = scrubPromptObject(json)
  const roles = Array.isArray(json.messages) ? normalizeRoles(json.messages) : { changed: false }
  if (roles.changed) json.messages = roles.messages

  if (!scrubbed && !roles.changed) return { body, changed: false }
  const next = JSON.stringify(json)
  return { body: isBytes ? Buffer.from(next, "utf8") : next, changed: true }
}

function canResend(body) {
  return body === undefined || body === null || typeof body === "string" || body instanceof Uint8Array
}

export const _internals = { headerObject, canResend, INBOUND_SIGNING_HEADERS, BIZ }