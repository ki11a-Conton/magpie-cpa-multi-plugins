// 请求路径 —— COSY 签名 + 请求体编码 + SSE 信封解包 + 错误分流。
//
// 移植自 upstream/cpa-multi-plugins/plugins/qoder/：
//   main.go applyCosyHeaders / endpointChatFor
//   body.go buildQoderBody          （见 body.mjs）
//   stream.go qoderUnwrapFrame      （信封解包，本文件）
//   stream.go aggregateQoderSSE     （非流式聚合，本文件）
//
// ⚠⚠ 铁律：`fetch` 里**不许读**已交回去的 Response body。上游只有流式，一旦读了
//   流，客户端只会收到第一段然后静默结束。要改动 body 就只能换一个新 Response
//   并去掉 content-length / content-encoding（core 的 sse.mjs 已经这么做了）。

import { req } from "../../core/http.mjs"
import { classifyStatus, jsonResponse, modelError, signInExpired, upstreamError } from "../../core/errors.mjs"
import { sseEvents, sseResponse } from "../../core/sse.mjs"
import { CHAT_PATH, regionOf, siteOf } from "./context.mjs"
import { buildQoderBody, cpaToUpstreamKey } from "./body.mjs"
import { cosyHeaders, qoderEncode } from "./protocol.mjs"
import { cosySessionFor } from "./session.mjs"
import { parseQueueSignal, queueExhaustedLine, queueRetryContinue, queueWaitForSignal } from "./queue.mjs"
import { agentLimitMessage, parseAgentLimit } from "./agent-limit.mjs"

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" }

/** 上游 5xx/网络抖动时本地重试一次（宿主不重试 5xx，重试必须发生在这里）。 */
const RETRY_DELAY_MS = 300

/** 把 init.body 读成字符串；读不出就当空。 */
async function bodyText(init) {
  const body = init?.body
  if (body === undefined || body === null) return ""
  if (typeof body === "string") return body
  if (body instanceof Uint8Array) return Buffer.from(body).toString("utf8")
  // 极少数客户端会把 body 交给流；读一次是安全的（它不是响应）
  try {
    return await new Response(body).text()
  } catch {
    return ""
  }
}

/** 从请求体里取模型名。 */
function modelOf(text) {
  try {
    const j = JSON.parse(text)
    return String(j?.model ?? "").trim()
  } catch {
    return ""
  }
}

/**
 * 解包一个上游 SSE 事件（stream.go qoderUnwrapFrame）。
 *
 * 返回：
 *   { kind: "payload", data }  真实 chunk，转发
 *   { kind: "done" }           [DONE]
 *   { kind: "skip" }           控制/元数据行，丢掉
 *   { kind: "error", status, message }  上游把错误塞进了 200 信封
 *
 * 为什么必须做这一步：上游把真实 chunk 包在 `{statusCodeValue, body}` 里，
 * 而错误也走同一条 data 通道。只取 body 不看 statusCodeValue 的话，
 * 「200 信封里的错误」会变成一次看起来成功的空回复（stream.go:965-972）。
 *
 * @param {{ event?: string, data: string }} frame
 */
export function unwrapFrame(frame) {
  const event = String(frame?.event ?? "").trim()
  if (event === "error") return { kind: "error", status: 0, message: "qoder upstream error event" }

  const payload = String(frame?.data ?? "").trim()
  if (!payload) return { kind: "skip" }
  // 裸 [DONE] 是标准 SSE 结束符，必须在 JSON 解析之前认出来（它不是合法 JSON）
  if (payload === "[DONE]") return { kind: "done" }

  /** @type {any} */
  let outer
  try {
    outer = JSON.parse(payload)
  } catch {
    // 不是 JSON：上游偶尔给碎片。原样放过会让严格客户端报错，丢掉更安全。
    return { kind: "skip" }
  }

  let body = payload
  if (outer && typeof outer === "object" && outer.body !== undefined && outer.body !== null) {
    // body 可能是对象，也可能是**对象形状的 JSON 字符串**（stream.go:998-1003）
    body = typeof outer.body === "string" ? outer.body : JSON.stringify(outer.body)
  }
  const status = Number(outer?.statusCodeValue ?? 0)

  if (String(body).trim() === "[DONE]") return { kind: "done" }

  /** @type {any} */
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
      // 原始 body 供 queue / agent-limit 解析（错误字段优先：票据也常放这里）
      raw: typeof body === "string" ? body : JSON.stringify(chunk),
    }
  }

  // 网关还会在 data 通道上插「裸元数据」对象
  // （{firstTokenDuration,totalDuration,serverDuration}）：既没有 choices 也没有
  // usage 的对象永远不可能是 chat chunk，转发出去严格客户端会拒收。
  if (chunk && typeof chunk === "object" && !Array.isArray(chunk)) {
    if (!("choices" in chunk) && !("usage" in chunk)) return { kind: "skip" }
  }

  return { kind: "payload", data: typeof body === "string" ? body : JSON.stringify(chunk) }
}

/** 把错误信封渲染成一行可 grep 的文本（stream.go describeQoderEnvelopeRejection 的要点）。 */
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
    /* 原样用 */
  }
  return String(text || "上游返回错误信封").slice(0, 500) + (status ? ` (status ${status})` : "")
}

/** 把一个上游错误映射成 magpie 认的三档（§五.6）。 */
function errorResponse(status, text, extraHeaders = {}) {
  const message = String(text ?? "").slice(0, 500) || `上游返回 HTTP ${status}`
  const cls = classifyStatus(status, message)

  if (cls.signIn && status === 401) throw signInExpired("Qoder 登录已失效，请重新登录")

  if (status === 429) return upstreamError(429, "qoder_rate_limited", message, extraHeaders)

  if (status >= 500) return upstreamError(status, "qoder_upstream_error", message, extraHeaders)

  // 403/404（以及本地重试也救不回来的 4xx）：只搁置这个模型
  return modelError(status === 404 ? 404 : 403, "qoder_model_unavailable", message)
}

/** 一次请求的签名头（每次重发都要重新签）。 */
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

/** code 115（agent 配额耗尽）→ 429 语义的可读错误，带重置时间。 */
function agentLimitResponse(limit) {
  const message = agentLimitMessage(limit)
  /** @type {Record<string,string>} */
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

/** 从上游 2xx/错误帧的原始 body 里识别 queue 票据 / 115。 */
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

/**
 * 发起一次聊天并处理 10605 排队重试 / 115 限额。
 *
 * 返回：
 *   { completion }             非流式成功（已聚合）
 *   { iterator, first, model } 流式已读到第一个有效 chunk（请求头还没发给客户端）
 *   { errorResponse }          已构造好的错误响应
 *
 * @param {{ session:any, auth:any, wire:string, target:string, modelKey:string, model:string, nonStreaming:boolean, signal?:AbortSignal }} opts
 */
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

    // ── 2xx ──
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

    // 流式：先读到第一个有效 chunk 再交回，期间发现 queue/115 还能正确重试。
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

/**
 * 流式：从已读到的第一个 chunk 继续，把解包后的帧逐条交回。
 * 错误帧只能作为一条 error chunk 发出（响应头已经发出去了）。
 */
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

function signInExpiredOrError(err) {
  return new Error(`Qoder 上游不可达：${err?.message ?? err}`)
}

/** 非流式：把 SSE 聚合成一个 chat.completion（stream.go aggregateQoderSSE 的要点）。 */
export function aggregateFrames(frames, model) {
  let id = `chatcmpl-${Date.now().toString(36)}`
  let created = Math.floor(Date.now() / 1000)
  let content = ""
  let reasoning = ""
  let finishReason = null
  /** @type {any} */
  let usage
  /** @type {Map<number, any>} */
  const tools = new Map()

  for (const raw of frames) {
    /** @type {any} */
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

/**
 * `auth.loader` 的实现。
 * @param {() => Promise<any>} getAuth
 */
export function loaderHook() {
  return async (getAuth) => {
    const auth = await getAuth()
    if (!auth?.access) return {}

    const site = siteOf(regionOf(auth))
    // 合成 base：客户端会拼 /chat/completions，我们用后缀认领自己的请求。
    // 它故意不等于真实端点 —— 一眼看出这个 URL 是插件造的，不是上游的。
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

        // 不是补全请求（/models 之类）→ 原样放行，不碰 body
        if (!/\/chat\/completions$/.test(pathname)) {
          return typeof fetch === "function" ? globalThis.fetch(input, init) : new Response("", { status: 502 })
        }

        const text = await bodyText(init)
        const requested = modelOf(text) || "auto"
        const modelKey = cpaToUpstreamKey(requested)

        /** @type {string} */
        let plainBody
        try {
          plainBody = buildQoderBody(safeJson(text), modelKey, String(auth?.metadata?.userType ?? ""))
        } catch (err) {
          // 请求形状问题（图像输入 / 没有 user 消息）：模型级，不要动账号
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

        // 流式：在 sendWithQueue 里已经读到第一个有效 chunk（期间遇到 queue/115
        // 已处理）；剩下的帧由解包器逐条交回。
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

export const _internals = { bodyText, modelOf, describeRejection, safeJson, isNonStreaming }