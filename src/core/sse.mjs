export function passThrough(response, extraHeaders = {}) {
  const headers = new Headers(response.headers)

  headers.delete("content-length")
  headers.delete("content-encoding")
  for (const [k, v] of Object.entries(extraHeaders ?? {})) {
    if (v === undefined || v === null) continue
    headers.set(k, String(v))
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

export async function* sseEvents(response) {
  if (!response.body) return
  const reader = response.body.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false })
  let buffer = ""
  let event = ""
  let data = []
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let idx
      while ((idx = buffer.search(/\r?\n/)) >= 0) {
        const line = buffer.slice(0, idx)
        buffer = buffer.slice(idx + (buffer[idx] === "\r" ? 2 : 1))
        if (line === "") {
          if (data.length) yield { event, data: data.join("\n") }
          event = ""
          data = []
          continue
        }
        if (line.startsWith(":")) continue
        const colon = line.indexOf(":")
        const field = colon < 0 ? line : line.slice(0, colon)
        let v = colon < 0 ? "" : line.slice(colon + 1)
        if (v.startsWith(" ")) v = v.slice(1)
        if (field === "event") event = v
        else if (field === "data") data.push(v)
      }
    }
    buffer += decoder.decode()
    if (data.length) yield { event, data: data.join("\n") }
  } finally {
    try {
      reader.releaseLock()
    } catch {

    }
  }
}

export function parseSSE(text) {

  const out = []
  let event = ""
  let data = []
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    if (raw === "") {
      if (data.length) out.push({ event, data: data.join("\n") })
      event = ""
      data = []
      continue
    }
    if (raw.startsWith(":")) continue
    const colon = raw.indexOf(":")
    const field = colon < 0 ? raw : raw.slice(0, colon)
    let v = colon < 0 ? "" : raw.slice(colon + 1)
    if (v.startsWith(" ")) v = v.slice(1)
    if (field === "event") event = v
    else if (field === "data") data.push(v)
  }
  if (data.length) out.push({ event, data: data.join("\n") })
  return out
}

export function sseResponse(frames, opts = {}) {
  const { headers = {}, done = true } = opts
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    async start(controller) {
      try {
        for await (const frame of frames) {
          if (frame === undefined || frame === null) continue
          const payload = typeof frame === "string" ? frame : JSON.stringify(frame)
          controller.enqueue(encoder.encode(`data: ${payload}\n\n`))
        }
        if (done) controller.enqueue(encoder.encode("data: [DONE]\n\n"))
      } catch (err) {

        const message = String( (err)?.message ?? err).replace(/\n/g, " ")
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: { message, type: "upstream_stream_error" } })}\n\n`))
      } finally {
        try {
          controller.close()
        } catch {

        }
      }
    },
  })
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      ...headers,
    },
  })
}

export function openAIChunk({ id, model, created, delta, finish_reason = null, usage }) {

  const chunk = {
    id: id ?? `chatcmpl-${Date.now().toString(36)}`,
    object: "chat.completion.chunk",
    created: created ?? Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta: delta ?? {}, finish_reason }],
  }
  if (usage) chunk.usage = usage
  return chunk
}

export function singleShotToSSE(json, { model, id } = {}) {
  const choice = json?.choices?.[0] ?? {}
  const message = choice.message ?? {}
  const created = json?.created ?? Math.floor(Date.now() / 1000)
  const chunkId = id ?? json?.id ?? `chatcmpl-${Date.now().toString(36)}`
  const frames = []

  const first = {}
  if (message.role) first.role = message.role
  if (typeof message.content === "string" && message.content) first.content = message.content
  if (Array.isArray(message.tool_calls) && message.tool_calls.length) first.tool_calls = message.tool_calls
  frames.push(openAIChunk({ id: chunkId, model, created, delta: first }))

  frames.push(openAIChunk({ id: chunkId, model, created, delta: {}, finish_reason: choice.finish_reason ?? "stop" }))
  const usage = normalizeUsage(json?.usage)
  if (usage) frames.push({ ...openAIChunk({ id: chunkId, model, created, delta: {} }), choices: [], usage })
  return sseResponse(frames)
}

export function normalizeUsage(u) {
  if (!u || typeof u !== "object") return undefined
  const prompt = num(u.prompt_tokens ?? u.input_tokens ?? u.promptTokens ?? u.inputTokens)
  const completion = num(u.completion_tokens ?? u.output_tokens ?? u.completionTokens ?? u.outputTokens)
  if (prompt === undefined && completion === undefined) return undefined
  const out = { prompt_tokens: prompt ?? 0, completion_tokens: completion ?? 0 }
  out.total_tokens = num(u.total_tokens) ?? out.prompt_tokens + out.completion_tokens
  const cached = num(u.cached_tokens ?? u.cache_read_input_tokens ?? u.prompt_tokens_details?.cached_tokens)
  if (cached !== undefined) out.prompt_tokens_details = { cached_tokens: cached }
  const reasoning = num(u.reasoning_tokens ?? u.completion_tokens_details?.reasoning_tokens)
  if (reasoning !== undefined) out.completion_tokens_details = { reasoning_tokens: reasoning }
  return out
}

export function ensureStreamUsage(body) {
  if (typeof body !== "string" && !(body instanceof Uint8Array)) return { body, changed: false, json: undefined }
  const isBytes = body instanceof Uint8Array
  const text = isBytes ? Buffer.from(body).toString("utf8") : body
  let json
  try {
    json = JSON.parse(text)
  } catch {
    return { body, changed: false, json: undefined }
  }
  if (!json || typeof json !== "object" || !Array.isArray(json.messages)) return { body, changed: false, json }
  if (json.stream !== true) return { body, changed: false, json }
  if (json.stream_options?.include_usage === true) return { body, changed: false, json }
  json.stream_options = { ...(json.stream_options ?? {}), include_usage: true }
  const next = JSON.stringify(json)
  return { body: isBytes ? Buffer.from(next, "utf8") : next, changed: true, json }
}

function num(v) {
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}
