// 请求路径：按模型 id 的谱系命名空间选通道，然后改写 + 转换 + 分错误。
//
//   `<name>` / `<name>-solo`  → CN IDE SOLO 通道（llm_utils_chat）
//   `<name>-intl` / auto/work → Intl Web SOLO remote 通道（chat_sessions + events）
//
// 谱系对不上（CN 凭证收到 -intl 模型，或反过来）→ **模型级 403**：宿主会换一张
// 凭证/换一个模型重试，而不会把这个账号标成登出。这是本插件最重要的一条分流。
//
// 依据：upstream/client.go:408-438（ChatStream）、sse_convert.go、
//       intlupstream/client.go:255-568。

import { jsonResponse, modelError } from "../../core/errors.mjs"
import { CN, isIntlModel, sanitizeModelName, staticModels, variantOf } from "./context.mjs"
import { soloHeaders } from "./headers.mjs"
import { blockDerivedDevice, deviceForChat, rememberDevice, repairCandidate } from "./device.mjs"
import { prepareBody } from "./payload.mjs"
import { frameResponse, responseForUpstream } from "./errors.mjs"
import { soloOnce, soloStream } from "./solosse.mjs"
import { intlOnce, intlStream } from "./intl.mjs"
import { parseJson, truncate } from "./util.mjs"
import { sanitizeMessages } from "./blocklist.mjs"
import { cacheConfig, cacheKeyFor, recordResponse, responseCache } from "./response-cache.mjs"

const RETRY_DELAYS_MS = [400]

export function loaderHook() {
  return async (getAuth) => {
    const auth = await getAuth()
    if (!auth?.access) return {}
    const variant = variantOf(auth)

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

        /** @type {any} */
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
          // 开场句脱敏同样作用于 Intl 通道（source 在两条 chat 路径前都调用）
          sanitizeMessages(messages)
          return wantsStream ? intlStream(auth, model, messages) : intlOnce(auth, model, messages)
        }

        const prepared = prepareBody(init?.body, { variant, resolvedModel: requested })
        const model = prepared.model || requested
        const target = `${CN.agentHost}${CN.epChat}`
        const cacheCfg = cacheConfig()
        const cacheKey = cacheKeyFor(auth, prepared.body, variant, cacheCfg)

        // 本地应答缓存（默认关闭，TRAE_CACHE=1 才生效）：命中时一个字节都不打上游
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
        // 设备形状修复用：这次聊天用哪套设备（可能是磁盘上记住的 15/64）
        const device = deviceForChat(auth, variant)
        for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
          if (attempt > 0) await sleep(RETRY_DELAYS_MS[attempt - 1], init?.signal)
          /** @type {Response} */
          let res
          try {
            res = await fetch(target, {
              method: "POST",
              headers: soloHeaders(auth, { stream: true, device }),
              body: prepared.body,
              signal: init?.signal,
            })
          } catch (err) {
            if (init?.signal?.aborted) throw err
            lastStatus = 0
            lastText = String(err?.message ?? err)
            continue
          }
          if (res.status >= 500) {
            lastStatus = res.status
            lastText = await res.text()
            continue
          }
          if (res.status >= 400) {
            lastText = await res.text()
            return responseForUpstream(res.status, lastText, { model, upstreamStatus: res.status })
          }
          // 上游 4011（流内错误、HTTP 200）本质是设备形状不匹配：用派生设备重发一次。
          // 只对「历史 16/32 形状的凭证」做，且每个账号只会多打这一次（结果记盘）。
          const peek = await peekStreamError(res)
          if (peek.code === 4011) {
            const candidate = repairCandidate(auth, variant)
            if (candidate) {
              const repaired = await retryWithDevice(auth, variant, candidate, target, prepared.body, init?.signal)
              if (repaired && !repaired.is4011) {
                rememberDevice(auth, candidate)
                const recorded = cacheKey ? recordResponse(repaired.response, cacheKey, cacheCfg) : repaired.response
                return wantsStream ? soloStream(recorded, { model }) : soloOnce(recorded, { model })
              }
              // 派生设备也不行 → 记下来，之后不再为这个账号多打一次
              blockDerivedDevice(auth)
            }
            // 走流内错误分流（frameResponse 认 4011 → 429 + 解释文案）
            let frame
            try {
              frame = JSON.parse(peek.raw)
            } catch {
              frame = { code: 4011, message: peek.raw || "exceeded the rate limit" }
            }
            return frameResponse(frame)
          }
          // 记录成功的原始 SSE 以便后续相同请求回放（非阻塞，失败不影响客户端）
          const recorded = cacheKey ? recordResponse(res, cacheKey, cacheCfg) : res
          return wantsStream ? soloStream(recorded, { model }) : soloOnce(recorded, { model })
        }

        return responseForUpstream(lastStatus || 502, lastText, { model, upstreamStatus: lastStatus || 502 })
      },
    }
  }
}

/**
 * 偷看 SSE 流开头的业务码（不消耗交还给宿主的那个响应）。
 *
 * Trae 的 4011 是 **HTTP 200 + 流内 event:error**，状态码层面看不出来；
 * 这里用 clone() 读一份开头，判断是不是 4011，原来的 Response 仍然完整
 * 地交给后续转换（clone 走 tee，两边的 body 独立）。
 *
 * 两个刻意的保守设计：
 *   · 只等一小段时间（1.5s）且只读一次——正常回答的首帧是 event:metadata，
 *     4011 的首帧就是 event:error，读一次足够，不能为了探测拖慢正常聊天；
 *   · **不 cancel** tee 出来的分支：undici 里 cancel 一半会等另一半被读走，
 *     而另一半正是要还给宿主的 body —— cancel 会直接死锁（本地实测卡 60s）。
 *
 * @param {Response} res
 * @returns {Promise<{ code: number, raw: string }>}
 */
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
      /* 释放锁失败无所谓 */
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

/**
 * 用另一套设备重发一次（设备形状修复）。
 * @returns {Promise<{ response: Response, is4011: boolean } | undefined>}
 */
async function retryWithDevice(auth, variant, device, target, body, signal) {
  try {
    const res = await fetch(target, {
      method: "POST",
      headers: soloHeaders(auth, { stream: true, device }),
      body,
      signal,
    })
    if (res.status >= 400) return undefined
    const peek = await peekStreamError(res)
    return { response: res, is4011: peek.code === 4011 || peek.code === 1001 }
  } catch {
    return undefined
  }
}

/** 给 ai-sdk 的 `/models` 探测（真实目录以 provider.models 为准）。 */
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