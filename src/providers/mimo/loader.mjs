// The request path for MiMo: one credential, two lanes, one OpenAI-compatible body.
//
// Responsibilities, in order:
//   1. resolve the lane and the real endpoint for this credential
//   2. rewrite the model (`mimo-auto` → `mimo-pro`; the sk gateway only serves
//      versioned ids) and drop the fields the desktop never sends
//   3. attach the lane's official header set
//   4. cookie lane only: a session bounce re-mints the service ticket and retries once
//   5. map failures to the three classes magpie acts on (model / sign-in / upstream)
//   6. hand a Response back — the body is only replaced when the frames must be
//      cleaned, and it is replaced with a stream, never drained and re-sent

import {
  DEFAULT_KEY_BASE,
  LANE_COOKIE,
  LANE_KEY,
  PRIVACY_STRIP_FIELDS,
  buildCookieHeader,
  chatEndpoint,
  cookieLaneHeaders,
  isModelAllowlistError,
  keyLaneHeaders,
  resolveAutoModel,
  skLaneModelId,
  stripProviderPrefix,
} from "./context.mjs"
import { PassTokenExpired, mintCredential } from "./exchange.mjs"
import { applyRememberedMint, rememberMint } from "./mint-cache.mjs"
import { classifyStatus, headerSafe, jsonResponse, modelError, upstreamError } from "../../core/errors.mjs"
import { sseEvents, sseResponse } from "../../core/sse.mjs"

const BASE_V1 = DEFAULT_KEY_BASE
const CHAT_PATH = /\/chat\/completions\b/

/** Read the credential out of the host's account record. */
export function credentialOf(auth) {
  const meta = auth?.metadata ?? {}
  const lane = meta.lane === LANE_COOKIE ? LANE_COOKIE : LANE_KEY
  const cookies = Array.isArray(meta.cookies) ? meta.cookies : []
  const cred = {
    lane,
    sk: String(auth?.access ?? auth?.key ?? "").trim(),
    baseURL: String(meta.baseURL ?? "").trim(),
    region: String(meta.region ?? "").trim(),
    sid: String(meta.sid ?? "").trim(),
    uid: String(meta.uid ?? "").trim(),
    cookies,
    keyName: String(meta.keyName ?? ""),
    ready: lane === LANE_COOKIE ? cookies.length > 0 : Boolean(String(auth?.access ?? auth?.key ?? "").trim()),
  }
  // Prefer a ticket this process minted more recently than the one on disk.
  if (lane === LANE_COOKIE) {
    const remembered = applyRememberedMint({ ...cred, cookies: [...cookies] })
    cred.cookies = remembered.cookies
    cred.region = remembered.region
    cred.sid = remembered.sid
    cred.ready = cred.cookies.length > 0
  }
  return cred
}

/** Headers for one upstream call on this credential's lane. */
export function laneHeaders(cred) {
  if (cred.lane === LANE_COOKIE) return cookieLaneHeaders(buildCookieHeader(cred.cookies, cred.sid))
  return keyLaneHeaders(cred.sk)
}

/**
 * Build the outbound body: model rewritten per lane, stream pinned by the caller,
 * privacy fields gone. Anything unparsable is returned untouched (the upstream
 * gets to answer, and its answer is what the client sees).
 */
export function buildChatBody(body, lane) {
  if (typeof body !== "string" && !(body instanceof Uint8Array)) return { body, model: "" }
  const isBytes = body instanceof Uint8Array
  const text = isBytes ? Buffer.from(body).toString("utf8") : body
  /** @type {any} */
  let json
  try {
    json = JSON.parse(text)
  } catch {
    return { body, model: "" }
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) return { body, model: "" }

  const requested = stripProviderPrefix(json.model)
  let upstream = resolveAutoModel(requested)
  if (lane === LANE_KEY) upstream = skLaneModelId(upstream)
  json.model = upstream
  for (const field of PRIVACY_STRIP_FIELDS) delete json[field]

  const next = JSON.stringify(json)
  return { body: isBytes ? Buffer.from(next, "utf8") : next, model: requested, upstream }
}

/** Drop the empty tool-call shells strict clients choke on; keep every legal value. */
export function cleanChunk(obj) {
  const choices = obj?.choices
  if (!Array.isArray(choices)) return false
  let changed = false
  for (const choice of choices) {
    const delta = choice?.delta
    if (!delta || typeof delta !== "object") continue
    if ("function_call" in delta && isEmpty(delta.function_call)) {
      delete delta.function_call
      changed = true
    }
    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length === 0) {
      delete delta.tool_calls
      changed = true
    }
    for (const noise of ["extra_fields", "refusal"]) {
      if (noise in delta && isEmpty(delta[noise])) {
        delete delta[noise]
        changed = true
      }
    }
  }
  return changed
}

function isEmpty(v) {
  return v === null || v === undefined || (typeof v === "object" && Object.keys(v).length === 0) || v === ""
}

/** Cookie-lane session bounce: 401, the 302 the upstream answers, or a login page as 200. */
export function cookieLaneSessionFault(status, contentTypes = "") {
  if (status === 401 || status === 302) return true
  if (status === 200 && String(contentTypes).toLowerCase().includes("text/html")) return true
  return false
}

/** One upstream call. Returns the raw Response so callers can inspect the status. */
async function attempt(cred, endpoint, body, signal) {
  return fetch(endpoint, {
    method: "POST",
    headers: laneHeaders(cred),
    body,
    signal,
  })
}

/** A real credential rejection: the host must mark only this account for re-login. */
function signInFailure(message) {
  return jsonResponse(
    { error: { type: "sign_in_error", code: "signed_out", message: `sign-in expired: ${message}` } },
    401,
  )
}

/** Turn an already-consumed failure body into the right class of error. */
function failureResponse(status, text, cred) {
  if (isModelAllowlistError(text)) {
    return modelError(403, "model_not_allowed", `这个账号的 Key 不允许使用该模型：${collapse(text)}`)
  }
  const cls = classifyStatus(status, text)
  if (cls.signIn) {
    return signInFailure(
      cred.lane === LANE_COOKIE
        ? `MiMo 桌面登录态已失效（HTTP ${status}）：请重新导入 cookie 通道，或改用 API Key。${collapse(text)}`
        : `MiMo API Key 被拒（HTTP ${status}）：请重新登录或换一个 Key。${collapse(text)}`,
    )
  }
  if (cls.modelLevel) return modelError(status, "model_unavailable", collapse(text))
  if (status >= 500) return upstreamError(status, cls.busy ? "upstream_busy" : "upstream_fault", collapse(text), { "x-upstream-status": String(status) })
  return new Response(text || null, {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "x-upstream-status": String(status) },
  })
}

/** Wrap the upstream SSE so error frames and empty tool-call shells never reach the client. */
export function cleanStream(response) {
  const upstream = sseEvents(response)
  async function* frames() {
    for await (const frame of upstream) {
      const data = String(frame?.data ?? "")
      if (!data || data === "[DONE]") continue
      let obj
      try {
        obj = JSON.parse(data)
      } catch {
        yield data // not JSON: the client decides, we do not swallow it
        continue
      }
      if (obj?.error) {
        const message = typeof obj.error === "string" ? obj.error : obj.error?.message ?? "上游返回了错误帧"
        throw new Error(collapse(message))
      }
      cleanChunk(obj)
      yield obj
    }
  }
  return sseResponse(frames(), { done: true })
}

function collapse(text, max = 240) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim()
  return s.length > max ? s.slice(0, max) + "…" : s
}

/**
 * `auth.loader` — receives `getAuth`, returns the fields magpie needs to route this
 * account's requests through our `fetch`.
 */
export async function loader(getAuth) {
  const auth = await getAuth()
  const cred = credentialOf(auth)
  if (!cred.ready) return {}

  return {
    baseURL: BASE_V1,
    apiKey: cred.lane === LANE_COOKIE ? "cookie-lane" : cred.sk,
    fetch: async (input, init = {}) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url ?? ""
      // Anything that is not a completion (model listing, images…) is not ours to rewrite.
      if (!CHAT_PATH.test(url)) return fetch(input, init)

      const built = buildChatBody(init.body, cred.lane)
      const body = built.body
      if (typeof body === "string" && !body.includes('"model"')) {
        return jsonResponse({ error: { type: "request_shape", message: "请求体不是带 model 字段的 JSON 对象" } }, 400)
      }

      const endpoint = chatEndpoint(cred)
      let response
      try {
        response = await attempt(cred, endpoint, body, init.signal)
      } catch (err) {
        if (err?.name === "AbortError") throw err
        return upstreamError(0, "network_error", `连不上 MiMo 上游：${String(err?.message ?? err)}`)
      }

      // ── cookie lane only: one re-mint, one retry ──────────────────────────
      if (cred.lane === LANE_COOKIE && cookieLaneSessionFault(response.status, response.headers.get("content-type") ?? "")) {
        const firstText = await response.text().catch(() => "")
        if (response.status === 401 && (isModelAllowlistError(firstText) || classifyStatus(response.status, firstText).modelLevel)) {
          return failureResponse(response.status, firstText, cred)
        }
        try {
          await mintCredential(cred, { regionMode: "auto" })
          rememberMint(cred)
        } catch (err) {
          if (err instanceof PassTokenExpired) {
            return signInFailure(
              `MiMo 桌面登录态已失效（${err.message}）：请重新导入 cookie 通道，或改用 API Key。`,
            )
          }
          return upstreamError(0, "exchange_failed", `兑换 serviceToken 失败：${String(err?.message ?? err)}`)
        }
        try {
          // Endpoint and headers are rebuilt from the mutated credential: a mint
          // can move the region, so a cached endpoint would be wrong.
          response = await attempt(cred, chatEndpoint(cred), body, init.signal)
        } catch (err) {
          return upstreamError(0, "network_error", `重试时连不上 MiMo 上游：${String(err?.message ?? err)}`)
        }
        if (cookieLaneSessionFault(response.status, response.headers.get("content-type") ?? "")) {
          const text = await response.text().catch(() => "")
          if (response.status === 401 && (isModelAllowlistError(text) || classifyStatus(response.status, text).modelLevel)) {
            return failureResponse(response.status, text, cred)
          }
          return signInFailure(`MiMo 会话仍然无效（HTTP ${response.status}）：${collapse(text)}`)
        }
      }

      // ── failure statuses ─────────────────────────────────────────────────
      if (response.status >= 400) {
        const text = await response.text().catch(() => "")
        return failureResponse(response.status, text, cred)
      }

      const contentType = String(response.headers.get("content-type") ?? "").toLowerCase()
      const laneHeader = { "x-mimo-lane": headerSafe(cred.lane), "x-mimo-model": headerSafe(built.upstream ?? "") }

      if (contentType.includes("text/event-stream")) {
        const wrapped = cleanStream(response)
        const headers = new Headers(wrapped.headers)
        for (const [k, v] of Object.entries(laneHeader)) headers.set(k, v)
        return new Response(wrapped.body, { status: 200, headers })
      }

      // Non-streaming: a 200 body carrying `error` is still a failure.
      const text = await response.text().catch(() => "")
      let json
      try {
        json = text ? JSON.parse(text) : undefined
      } catch {
        json = undefined
      }
      if (json?.error) {
        const message = typeof json.error === "string" ? json.error : json.error?.message ?? "上游返回了错误"
        return failureResponse(Number(json.error?.code) || 502, message, cred)
      }
      if (json === undefined && text) {
        return new Response(text, { status: 200, headers: { "content-type": contentType || "text/plain", ...laneHeader } })
      }
      return new Response(JSON.stringify(json ?? {}), {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8", ...laneHeader },
      })
    },
  }
}