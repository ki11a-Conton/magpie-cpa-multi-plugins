import { jsonResponse, modelError } from "../../core/errors.mjs"
import { baseFor, regionOf, staticModels } from "./context.mjs"
import { conversationIds } from "./conversation.mjs"
import { chatHeaders } from "./headers.mjs"
import { prefetchTuringDeviceToken, turingEnforced, turingExpected, turingStatus, withTuringDeviceToken } from "./turing.mjs"
import { prepareForAuth } from "./payload.mjs"
import { modelRateLimitedUntil, renderResetAt, responseForUpstream } from "./errors.mjs"
import { chatOnce, chatStream } from "./stream.mjs"
import { acquireAccountSlot, holdResponse } from "./throttle.mjs"
import { parseJson, truncate } from "./util.mjs"

const RETRY_DELAYS_MS = [400, 1200]

export function loaderHook() {
  return async (getAuth) => {
    const auth = await getAuth()
    const access = String(auth?.access ?? auth?.key ?? "")
    if (!access) return {}
    const region = regionOf(auth)
    const base = baseFor(region)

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

        const until = requested ? modelRateLimitedUntil(uid, requested) : 0
        if (until) {
          return modelError(
            403,
            "model_rate_limited",
            `上游模型级频率限制（code 6004）仍在生效中——「${requested}」将于 ${renderResetAt(until)} 重置；` +
              `同一账号的其他模型不受影响，请切换模型。`,
          )
        }

        const releaseSlot = await acquireAccountSlot(uid, init?.signal)
        let handedOff = false
        let released = false
        const releaseOnce = () => {
          if (released) return
          released = true
          releaseSlot?.()
        }
        try {
          const prepared = prepareForAuth(init?.body, auth)

          const conversation = conversationIds(auth, {
            headers: init?.headers,
            messages: parsed?.messages,
            officialMessageId: region === "cn",
          })
          const headers = chatHeaders(auth, { conversation })

          await withTuringDeviceToken(headers, auth)
          const hasDeviceToken = Boolean(headers["x-device-token"])
          const turingTokenMissing = !hasDeviceToken && turingExpected(auth)
          if (!hasDeviceToken && turingEnforced(auth)) {
            const st = turingStatus()
            return jsonResponse(
              {
                error: {
                  type: "upstream_error",
                  code: "turing_token_unavailable",
                  message:
                    "WorkBuddy CN 需要 X-Device-Token（腾讯图灵盾），但本地拿不到设备令牌——请求没有发出，登录态保持原样、没有花 refresh token。" +
                    `本地令牌源：${st.sdk ? `SDK ${st.productVersion || "?"}，取令牌错误 ${st.error || "?"}` : `没找到 turing-sdk（查过：${(st.searched || []).join(" ; ").slice(0, 600)}）`}。` +
                    "请装/升级官方 WorkBuddy 桌面端（Windows 或 macOS，需含 native/turing-sdk）后重启 magpie；" +
                    "自定义安装位置可用环境变量 CPA_WORKBUDDY_DIR 指向含 resources 的安装目录；" +
                    "若你明确知道自己在做什么，可设环境变量 CPA_WORKBUDDY_TURING_FAIL_OPEN=1 强行无令牌放行（掉登录态风险自负）。",
                },
              },
              503,
              { "x-magpie-sign-in": "kept" },
            )
          }

          const target = `${base}/v2/chat/completions`

          let lastStatus = 0
          let lastText = ""
          for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
            if (attempt > 0) await sleep(RETRY_DELAYS_MS[attempt - 1], init?.signal)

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
              continue
            }
            if (res.status >= 400) {
              lastText = await res.text()
              return responseForUpstream(res.status, lastText, {
                auth,
                model: requested,
                upstreamStatus: res.status,
                wwwAuthenticate: res.headers.get("www-authenticate") ?? "",
                turingTokenMissing,
              })
            }

            const wantsStream = parsed?.stream === true && init?.body !== undefined
            const onError = (err) => frameResponse(err, { auth, model: requested, turingTokenMissing })
            const response = wantsStream
              ? await chatStream(res, { model: requested, auth, onError })
              : await chatOnce(res, { model: requested, auth, onError })
            if (!releaseSlot) return response
            handedOff = true
            return holdResponse(response, releaseOnce)
          }

          return responseForUpstream(lastStatus || 502, lastText, {
            auth,
            model: requested,
            upstreamStatus: lastStatus || 502,
          })
        } finally {
          if (!handedOff) releaseOnce()
        }
      },
    }
  }
}

function frameResponse(err, ctx) {
  const code = Number(err?.code ?? 0)
  const message = String(err?.message ?? "上游流内错误")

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