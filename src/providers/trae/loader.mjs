import { jsonResponse, modelError } from "../../core/errors.mjs"
import { CN, isIntlModel, PROVIDER, sanitizeModelName, staticModels, variantOf } from "./context.mjs"
import { soloHeaders } from "./headers.mjs"
import { blockDerivedDevice, deviceForChat, rememberDevice, repairCandidate } from "./device.mjs"
import { prepareBody } from "./payload.mjs"
import { frameResponse, responseForUpstream } from "./errors.mjs"
import { soloOnce, soloStream } from "./solosse.mjs"
import { intlOnce, intlStream } from "./intl.mjs"
import { v5Send } from "./v5.mjs"
import { parseJson, truncate } from "./util.mjs"
import { sanitizeMessages } from "./blocklist.mjs"
import { cacheConfig, cacheKeyFor, recordResponse, responseCache } from "./response-cache.mjs"

const RETRY_DELAYS_MS = [400]

export function loaderHook() {
  return async (getAuth, pluginInput) => {
    const auth = await getAuth()
    if (!auth?.access) return {}
    const variant = variantOf(auth)
    // 插件选项（供应商编辑器 → 插件选项）：magpie.option(provider, key) 只有在用户
    // 明确关掉时才是 false；没有 magpie 宿主（OpenCode / 测试）时视为开。
    const optionOn = (key) => pluginInput?.magpie?.option?.(PROVIDER, key) !== false
    const v5Channel = optionOn("agent_v5")

    return {
      baseURL: `${CN.agentHost}/api/agent/v3`,
      apiKey: "placeholder",
      fetch: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url
        const path = pathOf(url)
        if (!/\/chat\/completions$/.test(path)) {
          if (/\/models$/.test(path)) return openAiModelList(variant)
          return jsonResponse(
            { error: { type: "not_found", code: "unsupported_path", message: `Trae 插件不支持 ${path}` } },
            404,
          )
        }

        const parsed = parseJson(
          typeof init?.body === "string"
            ? init.body
            : init?.body instanceof Uint8Array
              ? Buffer.from(init.body).toString("utf8")
              : undefined,
        )
        const requested = String(parsed?.model ?? "").trim()
        const wantsStream = parsed?.stream === true
        const messages = Array.isArray(parsed?.messages) ? parsed.messages : []

        const intlModel = isIntlModel(requested)
        if (intlModel && variant !== "intl") {
          return modelError(
            403,
            "variant_mismatch",
            `模型「${requested}」属于 Trae Intl 通道，而这张凭证是 ${variant.toUpperCase()} 谱系——` +
              `请改用 CN/SOLO 模型（不带 -intl 后缀），或登录 Trae Intl 账号。`,
          )
        }
        if (!intlModel && variant === "intl") {
          return modelError(
            403,
            "variant_mismatch",
            `这张凭证是 Trae Intl 谱系，只能用带 -intl 后缀的模型（或 auto / work）；` +
              `「${requested}」是 CN/SOLO 模型，请换模型或登录 CN 账号。`,
          )
        }

        if (intlModel) {
          const model = sanitizeModelName(requested, variant)

          sanitizeMessages(messages)
          return wantsStream ? intlStream(auth, model, messages) : intlOnce(auth, model, messages)
        }

        const prepared = prepareBody(init?.body, { variant, resolvedModel: requested })
        const model = prepared.model || requested
        const json = prepared.json ?? parseJson(prepared.body) ?? {}
        const cacheCfg = cacheConfig()
        const cacheKey = cacheKeyFor(auth, prepared.body, variant, cacheCfg, v5Channel ? "v5" : "legacy")

        if (cacheKey) {
          const hit = responseCache.lookup(cacheKey, cacheCfg)
          if (hit) {
            const replayed = new Response(hit.raw, {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            })
            return wantsStream ? soloStream(replayed, { model }) : soloOnce(replayed, { model })
          }
        }

        let lastStatus = 0
        let lastText = ""

        const device = deviceForChat(auth, variant)
        const legacyTarget = `${CN.agentHost}${CN.epChat}`
        // 插件选项 agent_v5（供应商编辑器 → 插件选项，默认开）：
        //   开 → CN/SOLO 聊天走 /api/agent/v5/generate（AES 密封体）；
        //   关 → 走旧 /api/agent/v3/llm_utils_chat 通道（2026-12-26 起多数账号 4011）。
        // v5Send 把 v5 事件回写成 v3 SOLO SSE，所以下面窥错 / 4011 修复 / 缓存 /
        // solosse 的尾巴对两条通道都适用。
        const sendChat = (dev, signal) =>
          v5Channel
            ? v5Send(auth, { json, model, device: dev, signal })
            : fetch(legacyTarget, {
                method: "POST",
                headers: soloHeaders(auth, { stream: true, device: dev }),
                body: prepared.body,
                signal,
              })
        for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
          if (attempt > 0) await sleep(RETRY_DELAYS_MS[attempt - 1], init?.signal)

          let res
          try {
            res = await sendChat(device, init?.signal)
          } catch (err) {
            if (init?.signal?.aborted) throw err
            lastStatus = 0
            lastText = String(err?.message ?? err)
            continue
          }
          if (res?.__fetchError) {
            if (init?.signal?.aborted) throw res.__fetchError
            lastStatus = 0
            lastText = String(res.__fetchError?.message ?? res.__fetchError)
            continue
          }
          if (res.status >= 500) {
            lastStatus = res.status
            lastText = await res.text().catch(() => "")
            continue
          }
          if (res.status >= 400) {
            // the adapter's own local 400 (empty_prompt) is already shaped
            if (res.headers?.get?.("x-cpa-local")) return res
            lastText = await res.text().catch(() => "")
            return responseForUpstream(res.status, lastText, { model, upstreamStatus: res.status })
          }

          const peek = await peekStreamError(res)
          if (peek.code === 4011) {
            const candidate = repairCandidate(auth, variant)
            if (candidate) {
              const repaired = await retryWithDevice(sendChat, candidate, init?.signal)
              if (repaired && !repaired.is4011) {
                rememberDevice(auth, candidate)
                const recorded = cacheKey ? recordResponse(repaired.response, cacheKey, cacheCfg) : repaired.response
                return wantsStream ? soloStream(recorded, { model }) : soloOnce(recorded, { model })
              }

              blockDerivedDevice(auth)
            }

            let frame
            try {
              frame = JSON.parse(peek.raw)
            } catch {
              frame = { code: 4011, message: peek.raw || "exceeded the rate limit" }
            }
            return frameResponse(frame)
          }

          const recorded = cacheKey ? recordResponse(res, cacheKey, cacheCfg) : res
          return wantsStream ? soloStream(recorded, { model }) : soloOnce(recorded, { model })
        }

        return responseForUpstream(lastStatus || 502, lastText, { model, upstreamStatus: lastStatus || 502 })
      },
    }
  }
}

async function peekStreamError(res) {
  if (!res.body || res.bodyUsed) return { code: 0, raw: "" }
  let text = ""
  let reader
  try {
    const clone = res.clone()
    reader = clone.body?.getReader()
    if (!reader) return { code: 0, raw: "" }
    const first = await Promise.race([
      reader.read(),
      new Promise((resolve) => {
        const t = setTimeout(() => resolve({ timeout: true }), 1500)
        t.unref?.()
      }),
    ])
    if (!first || first.timeout) return { code: 0, raw: "" }
    if (!first.done && first.value) text = new TextDecoder().decode(first.value, { stream: true })
  } catch {
    return { code: 0, raw: "" }
  } finally {
    try {
      reader?.releaseLock()
    } catch {

    }
  }
  if (!/event:error/.test(text)) return { code: 0, raw: "" }
  const m = text.match(/event:error\s+data:(\{[^\n]*\})/)
  if (!m) return { code: 0, raw: "" }
  let code = 0
  try {
    code = Number(JSON.parse(m[1])?.code ?? 0) || 0
  } catch {
    code = 0
  }
  return { code, raw: m[1] }
}

async function retryWithDevice(sendChat, device, signal) {
  try {
    const res = await sendChat(device, signal)
    if (res?.__fetchError || !res || res.status >= 400) return undefined
    const peek = await peekStreamError(res)
    return { response: res, is4011: peek.code === 4011 || peek.code === 1001 }
  } catch {
    return undefined
  }
}

function openAiModelList(variant) {
  const table = staticModels()
  const data = []
  for (const [id, m] of Object.entries(table)) {
    const intl = id.endsWith("-intl") || id === "auto" || id === "work"
    if (variant === "intl" ? !intl : intl) continue
    data.push({ id, object: "model", owned_by: "cpa-trae", name: m?.name ?? id })
  }
  return jsonResponse({ object: "list", data, _variant: variant }, 200)
}

function pathOf(url) {
  const s = String(url ?? "")
  try {
    return new URL(s).pathname
  } catch {
    return s.split("?")[0]
  }
}

function sleep(ms, signal) {
  if (!(ms > 0)) return Promise.resolve()
  return new Promise((resolve) => {
    const t = setTimeout(done, ms)
    function done() {
      clearTimeout(t)
      signal?.removeEventListener?.("abort", done)
      resolve()
    }
    signal?.addEventListener?.("abort", done, { once: true })
  })
}

export { truncate }