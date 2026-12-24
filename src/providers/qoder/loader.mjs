import { classifyStatus, jsonResponse, modelError, signInExpired, upstreamError } from "../../core/errors.mjs"
import { sseEvents, sseResponse } from "../../core/sse.mjs"
import { CHAT_PATH, regionOf, siteOf } from "./context.mjs"
import { buildQoderBody, cpaToUpstreamKey } from "./body.mjs"
import { cosyHeaders, qoderEncode } from "./protocol.mjs"
import { cosySessionFor } from "./session.mjs"
import { parseQueueSignal, queueExhaustedLine, queueRetryContinue, queueWaitForSignal } from "./queue.mjs"
import { agentLimitMessage, parseAgentLimit } from "./agent-limit.mjs"

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" }

const RETRY_DELAY_MS = 300

async function bodyText(init) {
  const body = init?.body
  if (body === undefined || body === null) return ""
  if (typeof body === "string") return body
  if (body instanceof Uint8Array) return Buffer.from(body).toString("utf8")

  try {
    return await new Response(body).text()
  } catch {
    return ""
  }
}

function modelOf(text) {
  try {
    const j = JSON.parse(text)
    return String(j?.model ?? "").trim()
  } catch {
    return ""
  }
}

export function unwrapFrame(frame) {
  const event = String(frame?.event ?? "").trim()
  if (event === "error") return { kind: "error", status: 0, message: "qoder upstream error event" }

  const payload = String(frame?.data ?? "").trim()
  if (!payload) return { kind: "skip" }

  if (payload === "[DONE]") return { kind: "done" }

  let outer
  try {
    outer = JSON.parse(payload)
  } catch {

    return { kind: "skip" }
  }

  let body = payload
  if (outer && typeof outer === "object" && outer.body !== undefined && outer.body !== null) {

    body = typeof outer.body === "string" ? outer.body : JSON.stringify(outer.body)
  }
  const status = Number(outer?.statusCodeValue ?? 0)

  if (String(body).trim() === "[DONE]") return { kind: "done" }

  let chunk
  try {
    chunk = JSON.parse(body)
  } catch {
    chunk = undefined
  }

  const hasError = chunk && typeof chunk === "object" && chunk.error !== undefined && chunk.error !== null
  if (status >= 400 || hasError) {
    return {
      kind: "error",
      status,
      message: describeRejection(chunk?.error ?? chunk, status),

      raw: typeof body === "string" ? body : JSON.stringify(chunk),
    }
  }

  if (chunk && typeof chunk === "object" && !Array.isArray(chunk)) {
    if (!("choices" in chunk) && !("usage" in chunk)) return { kind: "skip" }
  }

  return { kind: "payload", data: typeof body === "string" ? body : JSON.stringify(chunk) }
}

function describeRejection(errorLike, status) {
  const pick = (v) => (typeof v === "string" ? v : v ? JSON.stringify(v) : "")
  let text = pick(errorLike)
  try {
    const obj = typeof errorLike === "string" ? JSON.parse(errorLike) : errorLike
    const detail = obj?.details ?? obj?.detail
    if (detail) text += ` | ${pick(detail)}`
    const msg = obj?.message ?? obj?.msg
    if (msg) text = `${pick(msg)} ${text}`
  } catch {

  }
  return String(text || "上游返回错误信封").slice(0, 500) + (status ? ` (status ${status})` : "")
}

function errorResponse(status, text, extraHeaders = {}) {
  const message = String(text ?? "").slice(0, 500) || `上游返回 HTTP ${status}`
  const cls = classifyStatus(status, message)

  if (cls.signIn && status === 401) throw signInExpired("Qoder 登录已失效，请重新登录")

  if (status === 429) return upstreamError(429, "qoder_rate_limited", message, extraHeaders)

  if (status >= 500) return upstreamError(status, "qoder_upstream_error", message, extraHeaders)

  return modelError(status === 404 ? 404 : 403, "qoder_model_unavailable", message)
}

function signedHeaders(session, auth, wire, target, modelKey) {
  const uid = String(auth?.metadata?.uid ?? auth?.uid ?? "")
  return cosyHeaders(session, { uid, body: wire, url: target, sse: true, modelKey })
}

function sleepMs(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener?.(
      "abort",
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
  })
}

function agentLimitResponse(limit) {
  const message = agentLimitMessage(limit)

  const headers = {}
  if (limit?.resetAt) {
    const secs = Math.max(1, Math.ceil((limit.resetAt - Date.now()) / 1000))
    headers["retry-after"] = String(secs)
  }
  return jsonResponse({ error: { type: "rate_limit_error", code: "qoder_agent_limit", message } }, 429, headers)
}

function queueFailureResponse(status, sig, attempt, waitedMs) {
  return upstreamError(status || 403, "qoder_queue_limit", queueExhaustedLine(sig, attempt, waitedMs))
}

function takeSpecialError(raw, status) {
  const s = String(raw ?? "")
  const sig = parseQueueSignal(s)
  if (sig.detected) {
    sig.status = status || sig.status
    return { kind: "queue", sig }
  }
  const lim = parseAgentLimit(s)
  if (lim) return { kind: "agentLimit", limit: lim }
  return null
}

async function sendWithQueue(opts) {
  const { session, auth, wire, target, modelKey, model, nonStreaming, signal } = opts
  let attempt = 0
  let waitedMs = 0
  let netRetries = 0
  let serverRetries = 0

  for (;;) {
    let response
    try {
      response = await fetch(target, {
        method: "POST",
        headers: signedHeaders(session, auth, wire, target, modelKey),
        body: wire,
        signal,
      })
    } catch (err) {
      if (signal?.aborted) throw err
      if (netRetries < 1) {
        netRetries += 1
        await sleepMs(RETRY_DELAY_MS, signal)
        continue
      }
      return { errorResponse: errorResponse(0, `网络错误：${err?.message ?? err}`) }
    }

    if (response.status >= 500 && serverRetries < 1) {
      const text = await response.text()
      const sp = takeSpecialError(text, response.status)
      if (sp?.kind === "queue") {
        if (queueRetryContinue(attempt, waitedMs, sp.sig)) {
          const w = queueWaitForSignal(sp.sig)
          await sleepMs(w, signal)
          waitedMs += w
          attempt += 1
          continue
        }
        return { errorResponse: queueFailureResponse(response.status, sp.sig, attempt, waitedMs) }
      }
      if (sp?.kind === "agentLimit") return { errorResponse: agentLimitResponse(sp.limit) }
      serverRetries += 1
      await sleepMs(RETRY_DELAY_MS, signal)
      continue
    }

    if (response.status >= 400) {
      const text = await response.text()
      const sp = takeSpecialError(text, response.status)
      if (sp?.kind === "queue") {
        if (queueRetryContinue(attempt, waitedMs, sp.sig)) {
          const w = queueWaitForSignal(sp.sig)
          await sleepMs(w, signal)
          waitedMs += w
          attempt += 1
          continue
        }
        return { errorResponse: queueFailureResponse(response.status, sp.sig, attempt, waitedMs) }
      }
      if (sp?.kind === "agentLimit") return { errorResponse: agentLimitResponse(sp.limit) }
      return { errorResponse: errorResponse(response.status, text) }
    }

    if (nonStreaming) {
      const frames = []
      let retry = false
      for await (const frame of sseEvents(response)) {
        const out = unwrapFrame(frame)
        if (out.kind === "skip") continue
        if (out.kind === "done") break
        if (out.kind === "error") {
          const sp = takeSpecialError(out.raw, out.status)
          if (sp?.kind === "queue") {
            if (queueRetryContinue(attempt, waitedMs, sp.sig)) {
              const w = queueWaitForSignal(sp.sig)
              await sleepMs(w, signal)
              waitedMs += w
              attempt += 1
              retry = true
              break
            }
            return { errorResponse: queueFailureResponse(out.status, sp.sig, attempt, waitedMs) }
          }
          if (sp?.kind === "agentLimit") return { errorResponse: agentLimitResponse(sp.limit) }
          return { errorResponse: errorResponse(out.status || 502, out.message) }
        }
        frames.push(out.data)
      }
      if (retry) continue
      if (frames.length === 0) {
        return { errorResponse: upstreamError(502, "qoder_empty_stream", `上游没有返回任何内容（model=${model}）`) }
      }
      const agg = aggregateFrames(frames, model)
      if (agg.error) return { errorResponse: errorResponse(502, JSON.stringify(agg.error)) }
      return { completion: agg.completion }
    }

    const iterator = sseEvents(response)[Symbol.asyncIterator]()
    let first = null
    let retry = false
    for (;;) {
      const step = await iterator.next()
      if (step.done) break
      const out = unwrapFrame(step.value)
      if (out.kind === "skip") continue
      if (out.kind === "done") break
      if (out.kind === "error") {
        const sp = takeSpecialError(out.raw, out.status)
        if (sp?.kind === "queue") {
          if (queueRetryContinue(attempt, waitedMs, sp.sig)) {
            const w = queueWaitForSignal(sp.sig)
            await sleepMs(w, signal)
            waitedMs += w
            attempt += 1
            retry = true
            await iterator.return?.().catch(() => {})
            break
          }
          return { errorResponse: queueFailureResponse(out.status, sp.sig, attempt, waitedMs) }
        }
        if (sp?.kind === "agentLimit") return { errorResponse: agentLimitResponse(sp.limit) }
        return { errorResponse: errorResponse(out.status || 502, out.message) }
      }
      first = out
      break
    }
    if (retry) continue
    if (!first) {
      return { errorResponse: upstreamError(502, "qoder_empty_stream", `上游没有返回任何内容（model=${model}）`) }
    }
    return { iterator, first, model }
  }
}

async function* streamFrames(iterator, first, model) {
  let sawPayload = false
  if (first) {
    sawPayload = true
    yield first.data
  }
  for (;;) {
    const step = await iterator.next()
    if (step.done) break
    const out = unwrapFrame(step.value)
    if (out.kind === "skip") continue
    if (out.kind === "done") break
    if (out.kind === "error") {
      const sp = takeSpecialError(out.raw, out.status)
      const message =
        sp?.kind === "agentLimit"
          ? agentLimitMessage(sp.limit)
          : sp?.kind === "queue"
            ? queueExhaustedLine(sp.sig, 0, 0)
            : out.message
      yield JSON.stringify({ error: { type: "qoder_upstream_error", message } })
      return
    }
    sawPayload = true
    yield out.data
  }
  if (!sawPayload) {
    yield JSON.stringify({
      error: { type: "qoder_empty_stream", message: `上游没有返回任何内容（model=${model}）` },
    })
  }
}

export function aggregateFrames(frames, model) {
  let id = `chatcmpl-${Date.now().toString(36)}`
  let created = Math.floor(Date.now() / 1000)
  let content = ""
  let reasoning = ""
  let finishReason = null

  let usage

  const tools = new Map()

  for (const raw of frames) {

    let chunk
    try {
      chunk = JSON.parse(raw)
    } catch {
      continue
    }
    if (chunk?.error) {
      return { error: chunk.error }
    }
    if (chunk?.id) id = chunk.id
    if (chunk?.created) created = chunk.created
    if (chunk?.usage) usage = chunk.usage
    const choice = chunk?.choices?.[0]
    if (!choice) continue
    const delta = choice.delta ?? {}
    if (typeof delta.content === "string") content += delta.content
    if (typeof delta.reasoning_content === "string") reasoning += delta.reasoning_content
    if (choice.finish_reason) finishReason = choice.finish_reason
    if (Array.isArray(delta.tool_calls)) {
      for (const call of delta.tool_calls) {
        const index = Number(call?.index ?? 0)
        const prev = tools.get(index) ?? { id: undefined, type: "function", function: { name: "", arguments: "" } }
        if (call?.id) prev.id = call.id
        if (call?.function?.name) prev.function.name += call.function.name
        if (call?.function?.arguments) prev.function.arguments += call.function.arguments
        tools.set(index, prev)
      }
    }
  }

  const message = { role: "assistant", content: content || null }
  if (reasoning) message.reasoning_content = reasoning
  if (tools.size) message.tool_calls = [...tools.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v)

  return {
    completion: {
      id,
      object: "chat.completion",
      created,
      model,
      choices: [{ index: 0, message, finish_reason: finishReason ?? "stop" }],
      ...(usage ? { usage } : {}),
    },
  }
}

export function loaderHook() {
  return async (getAuth) => {
    const auth = await getAuth()
    if (!auth?.access) return {}

    const site = siteOf(regionOf(auth))

    const baseURL = `${site.gateway}/algo/api/v2/service/pro/sse`

    return {
      baseURL,
      apiKey: "cosy-signed",
      fetch: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url
        let pathname = ""
        try {
          pathname = new URL(String(url)).pathname
        } catch {
          pathname = String(url ?? "")
        }

        if (!/\/chat\/completions$/.test(pathname)) {
          return typeof fetch === "function" ? globalThis.fetch(input, init) : new Response("", { status: 502 })
        }

        const text = await bodyText(init)
        const requested = modelOf(text) || "auto"
        const modelKey = cpaToUpstreamKey(requested)

        let plainBody
        try {
          plainBody = buildQoderBody(safeJson(text), modelKey, String(auth?.metadata?.userType ?? ""))
        } catch (err) {

          return modelError(403, "qoder_bad_request", String(err?.message ?? err))
        }

        const wire = qoderEncode(plainBody)
        const target = site.gateway + CHAT_PATH
        const session = cosySessionFor(auth)

        const sent = await sendWithQueue({
          session,
          auth,
          wire,
          target,
          modelKey,
          model: requested,
          nonStreaming: isNonStreaming(text),
          signal: init?.signal,
        })
        if (sent.errorResponse) return sent.errorResponse
        if (sent.completion) return jsonResponse(sent.completion, 200, JSON_HEADERS)

        return sseResponse(streamFrames(sent.iterator, sent.first, requested))
      },
    }
  }
}

function safeJson(text) {
  try {
    const j = JSON.parse(text)
    return j && typeof j === "object" ? j : {}
  } catch {
    return {}
  }
}

function isNonStreaming(text) {
  try {
    return JSON.parse(text)?.stream === false
  } catch {
    return false
  }
}
