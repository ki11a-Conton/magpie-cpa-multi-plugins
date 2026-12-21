// 请求路径：`/chat/completions` 的改写、鉴权头、错误分流。
//
// 这个钩子只做四件事：
//   1. body 换成上游认的形状（payload.mjs）
//   2. 头换成该 realm/平台的头族（headers.mjs）
//   3. 发出去，**不读流**（HOOKS §六.5）
//   4. 回来的东西按错误级别分流（errors.mjs / stream.mjs）
//
// 两条容易踩的：
//   · 我们**必须**用 chatStream/chatOnce 再包一层 —— 上游永远只会 SSE 回包（非流式
//     请求到上游会被 400 11101 拒），而客户端可能要 JSON。读流在这里是合法的，
//     因为读完之后我们交回的是**新** Response，不是被抽干的那一个。
//   · 6004 模型级限流的快速失败走 (uid, model) 注册表，键带账号 —— 别用模块级单值。

import { jsonResponse, modelError } from "../../core/errors.mjs"
import { baseFor, regionOf, staticModels } from "./context.mjs"
import { conversationIds } from "./conversation.mjs"
import { chatHeaders } from "./headers.mjs"
import { prefetchTuringDeviceToken, withTuringDeviceToken } from "./turing.mjs"
import { prepareForAuth } from "./payload.mjs"
import { modelRateLimitedUntil, renderResetAt, responseForUpstream } from "./errors.mjs"
import { chatOnce, chatStream } from "./stream.mjs"
import { parseJson, truncate } from "./util.mjs"

/** 5xx 的本地重试节奏（宿主不重试 5xx，我们得自己吸收）。 */
const RETRY_DELAYS_MS = [400, 1200]

export function loaderHook() {
  return async (getAuth) => {
    const auth = await getAuth()
    const access = String(auth?.access ?? auth?.key ?? "")
    if (!access) return {}
    const region = regionOf(auth)
    const base = baseFor(region)
    // 5.13.2：预热 Turing 设备 token（后台，不阻塞 loader 返回）
    prefetchTuringDeviceToken()

    return {
      baseURL: `${base}/v2`,
      apiKey: "placeholder",
      fetch: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url
        const path = pathOf(url)

        if (!/\/chat\/completions$/.test(path)) {
          if (/\/models$/.test(path)) return openAiModelList(auth)
          return jsonResponse(
            { error: { type: "not_found", code: "unsupported_path", message: `CodeBuddy 插件不支持 ${path}` } },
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
        const uid = String(auth?.metadata?.uid ?? "")

        // 6004 封窗里：本地快速失败，别再打上游（model_ratelimit.go:206-235）
        const until = requested ? modelRateLimitedUntil(uid, requested) : 0
        if (until) {
          return modelError(
            403,
            "model_rate_limited",
            `上游模型级频率限制（code 6004）仍在生效中——「${requested}」将于 ${renderResetAt(until)} 重置；` +
              `同一账号的其他模型不受影响，请切换模型。`,
          )
        }

        const prepared = prepareForAuth(init?.body, auth)
        // 会话 id 必须稳定，否则上游提示词缓存永远 miss（见 conversation.mjs 的实测）。
        // 优先用入站请求头里的 session，其次「这条对话的第一条 user 消息」，
        // 两者都没有就按账号稳定，绝不随机。
        const conversation = conversationIds(auth, {
          headers: init?.headers,
          messages: parsed?.messages,
          officialMessageId: region === "cn",
        })
        const headers = chatHeaders(auth, { conversation })
        // 5.13.2 新增 Turing 设备风控头（X-Device-Token）；SDK 不可用/非对应 realm 时自动省略
        await withTuringDeviceToken(headers, auth)
        // 客户端自带的头若与协议冲突，以协议为准（上面的集合并未包含它们）
        const target = `${base}/v2/chat/completions`

        let lastStatus = 0
        let lastText = ""
        for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
          if (attempt > 0) await sleep(RETRY_DELAYS_MS[attempt - 1], init?.signal)
          /** @type {Response} */
          let res
          try {
            res = await fetch(target, {
              method: "POST",
              headers,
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
            continue // 本地吸收重试
          }
          if (res.status >= 400) {
            lastText = await res.text()
            return responseForUpstream(res.status, lastText, { auth, model: requested, upstreamStatus: res.status })
          }

          const wantsStream = parsed?.stream === true && init?.body !== undefined
          const onError = (err) => frameResponse(err, { auth, model: requested })
          return wantsStream
            ? chatStream(res, { model: requested, auth, onError })
            : chatOnce(res, { model: requested, auth, onError })
        }

        // 5xx 全都过了：503（可重试）+ 原始码，绝不能裸 502
        return responseForUpstream(lastStatus || 502, lastText, {
          auth,
          model: requested,
          upstreamStatus: lastStatus || 502,
        })
      },
    }
  }
}

/** 流内错误帧 → 响应（错误帧的 code 决定级别）。 */
function frameResponse(err, ctx) {
  const code = Number(err?.code ?? 0)
  const message = String(err?.message ?? "上游流内错误")
  // 6004 / 1005 这类业务码：按错误码走同一张分级表
  if (code === 6004) return responseForUpstream(429, JSON.stringify({ code, msg: message }), ctx)
  if (code === 11102) return responseForUpstream(400, JSON.stringify({ code, msg: message }), ctx)
  if (code === 11115) return responseForUpstream(400, JSON.stringify({ code, msg: message }), ctx)
  if (code === 11128) return responseForUpstream(400, JSON.stringify({ code, msg: message }), ctx)
  if (code === 401) return responseForUpstream(401, message, ctx)
  if (code === 402) return responseForUpstream(402, message, ctx)
  return jsonResponse(
    {
      error: {
        type: "upstream_error",
        code: code ? `upstream_${code}` : "stream_error",
        message: truncate(message, 300),
      },
    },
    400,
  )
}

/** 给 ai-sdk 用的 `/models`（它偶尔会探测）。目录以 provider.models 为准。 */
function openAiModelList(auth) {
  const table = staticModels()
  const data = Object.entries(table).map(([id, m]) => ({
    id,
    object: "model",
    owned_by: "cpa-workbuddy",
    name: m?.name ?? id,
  }))
  return jsonResponse({ object: "list", data, _realm: regionOf(auth) }, 200)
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