// 请求路径 —— coding-plan 的 OpenAI 兼容网关直通 + role 归一。
//
// 移植自 upstream/cpa-multi-plugins/plugins/zcode/{executor.go,stream.go,main.go}，
// 并带上 dj 2026-11-21 在 zcode-patched-source（0.3.1）里的 role 归一修复。
//
// 与 Qoder 最大的不同：**body 基本不改**。上游就是 OpenAI 兼容的
// /chat/completions，magpie 发什么就转发什么，我们只加：
//   ① g6n 身份头（X-ZCode-Agent 内联）
//   ② 五个 trace 头（x-session-id 同时是签名消息的一部分）
//   ③ Authorization: Bearer {聊天凭据}
//   ④ UA 追加 ai-sdk/anthropic 后缀
//   ⑤ V4 签名头（fail-open：签不出就不带）
//   ⑥ body 变换（roles.mjs + sanitize.mjs，dj zcode-patched-source 0.3.1）：
//      内容门清洗（防 405+3012 整请求拦截）+ role 归一（GLM 400/1214）。
//      都未命中时 body 逐字节不变；命中时重写，**重试也用重写后的 body**。
//
// 只有**错误**响应才读 body（那时我们要换掉它）；流式响应原样交回。

import { classifyStatus, modelError, signInExpired, upstreamError } from "../../core/errors.mjs"
import { baseFor, planOf, PLAN_START, PROVIDER_NAME } from "./context.mjs"
import { identityConfig, llmIdentityHeaders, traceHeaders, withSdkUserAgent } from "./identity.mjs"
import { isVerifyFailure, noteVerifyRejection, signRequest } from "./signing.mjs"
import { startPlanChat, startPlanEligible } from "./startplan.mjs"
import { normalizeRoles } from "./roles.mjs"
import { scrubPromptObject } from "./sanitize.mjs"
import { acquireAccountSlot, AccountBusy } from "./concurrency.mjs"
import { classifyGateAck } from "./gate.mjs"

/** 入站时必须剥掉的签名头（伪造值会让上游验签失败，或让我们的签名被跳过）。 */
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

/** 业务码 → 处置（anthropic.go 的 failure-provider-business-codes 全表要点）。 */
const BIZ = {
  // 上下文超限：只死这个请求的形状，账号没事
  1261: { kind: "model", note: "上下文超限" },
  // 鉴权：真登录失效
  1006: { kind: "signIn", note: "鉴权失败" },
  // 额度用尽（4.0.0 实测：旧版号头直打上游 glm-5.4 → 1005 exceed quota limit）
  1005: { kind: "model", note: "额度用尽" },
  // 过载 / 限流：可重试
  1312: { kind: "retry", note: "上游过载" },
  1302: { kind: "retry", note: "限流" },
  1303: { kind: "retry", note: "限流" },
  1305: { kind: "retry", note: "限流" },
  // 限流但不可重试：别让宿主原地打转
  1304: { kind: "busy", note: "限流" },
  1308: { kind: "busy", note: "限流" },
  1310: { kind: "busy", note: "限流" },
  1313: { kind: "busy", note: "限流" },
  3008: { kind: "busy", note: "限流" },
  3009: { kind: "busy", note: "限流" },
  3010: { kind: "busy", note: "限流" },
  // 安全校验（验证码挑战）：账号级风控，既不登出也不怪模型
  3007: { kind: "guard", note: "安全校验（需人机验证，插件不做验证码）" },
  // 参数非法：请求形状问题
  3001: { kind: "model", note: "参数错误" },
  3005: { kind: "model", note: "参数错误" },
  3006: { kind: "model", note: "参数错误" },
  3012: { kind: "signIn", note: "需要重新登录" },
}

/** 从响应体里抠业务码。 */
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
    /* 非 JSON：交给状态码 */
  }
  return 0
}

/**
 * 把一次上游失败映射到 magpie 的三档。
 * @param {number} status
 * @param {string} text
 * @returns {Response}
 * @throws 登录失效时抛 signInExpired（宿主据此只标记这个账号）
 */
export function errorResponse(status, text) {
  const message = String(text ?? "").slice(0, 500) || `上游返回 HTTP ${status}`
  const code = businessCodeOf(text)
  const hit = code ? BIZ[code] : undefined

  // 1113 = 没有覆盖该模型的资源包（只有这个模型不可用，换个模型就行）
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
  // 其余 4xx（含 400 参数错）都按模型级吸收：它们重试也不会变好
  return modelError(403, "zcode_request_rejected", message)
}

/** 把 init.headers（Headers | 对象 | 数组）摊平成普通对象。 */
function headerObject(headers) {
  if (!headers) return {}
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    return Object.fromEntries(headers.entries())
  }
  if (Array.isArray(headers)) return Object.fromEntries(headers)
  return { ...headers }
}

/**
 * `auth.loader` 实现。
 * @param {() => Promise<any>} getAuth
 */
export function loaderHook() {
  return async (getAuth) => {
    const auth = await getAuth()
    if (!auth?.access) return {}

    const base = baseFor(auth)
    const appVersion = identityConfig().appVersion
    const projectTokenMode = auth?.metadata?.credentialMode === "project-token"

    return {
      baseURL: base,
      // 聊天凭据就是 agent 要用的 apiKey（{id}.{secret} 或裸 id）
      apiKey: String(auth.access),
      fetch: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url
        let pathname = ""
        try {
          pathname = new URL(String(url)).pathname
        } catch {
          pathname = String(url ?? "")
        }

        // 只接管补全请求（/models 之类原样放行）
        if (!/\/chat\/completions$/.test(pathname)) return globalThis.fetch(input, init)

        // 每账号并发闸门（dj zcode 0.3.2 的 concurrency.go；magpie 默认每号 1）。
        // 拿不到槽先排队（默认 60s），等不到返回 busy —— 宿主换号重试，账号不记冷却。
        // ⚠ 闸门包住整个请求生命周期：签名重试梯子也算占用。
        const slot = await acquireAccountSlot(auth)
        if (!slot.ok) throw new AccountBusy()

        // 请求体变换（dj 的 zcode-patched-source 0.3.1，单次解析、依序两个变换）：
        //   ① 内容门清洗（sanitize.mjs，防 405+3012 整请求拦截）
        //   ② role 归一（roles.mjs，GLM 400/1214：developer→system、孤儿 tool→user）
        // 都未命中时 body 逐字节不变（零成本直通）。
        const prepared = prepareRequestBody(init?.body)

        /** @type {Record<string, string>} */
        const headers = headerObject(init?.headers)
        for (const k of Object.keys(headers)) {
          if (INBOUND_SIGNING_HEADERS.includes(k.toLowerCase())) delete headers[k]
        }
        // g6n 身份（含 X-ZCode-Agent: glm）+ trace（x-session-id 参与签名）
        Object.assign(headers, llmIdentityHeaders(identityConfig()), traceHeaders())
        headers.authorization = `Bearer ${String(auth.access)}`
        if (!headers["content-type"]) headers["content-type"] = "application/json"
        withSdkUserAgent(headers)

        const requestInit = { ...init, method: init?.method ?? "POST", headers, body: prepared.body }

        // 第一次：签名（fail-open，签不出就不带）
        // 项目访问令牌（project-token）不是 {id}.{secret} 形状，不需要也不能走 V4 签名
        if (!projectTokenMode) {
          await signRequest(headers, {
            url: String(url),
            credential: String(auth.access),
            appVersion,
            sessionId: headers["x-session-id"],
          })
        }

        // release 的作用域：包住签名重试梯子到返回为止。
        // ⚠ magpie 流式语义下，fetch 返回时 Response 的 body 可能还没被消费 ——
        //   与 Go 的 pump goroutine 交接不同，宿主拿着 Response 流式读，
        //   所以**返回时释放**是安全的（并发窗口覆盖到请求发出，而不是整条流读完）。
        let slotReleased = false
        const releaseOnce = () => {
          if (slotReleased) return
          slotReleased = true
          slot.release()
        }

        try {
          // ── Start Plan 通道（2026-12-18）───────────────────────────────────
          // Start Plan 的免费额度不在 coding-plan 网关里（那边回 1113），
          // 走官方 Anthropic Messages 网关 + plan JWT + 官方 system 块。
          // 只有「当前有生效的 Start Plan 额度覆盖这个模型」时才切换；
          // 额度花光/未生效时自动回退 coding-plan（project token）路径。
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
            // eligible === undefined：余额没读到（瞬断），不能直接当作无 Start Plan；
            // 先试 Start Plan，失败再回退 coding 路径。
            // eligible === true：确定有 Start Plan，则**不要**在 Start Plan 失败时回退
            // coding 路径——coding 会回 1113 并显示成 403「没有资源包」，掩盖真实原因
            // （例如 Start Plan 的 3008 并发限流）。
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
                // undefined：Start Plan 未成功 → 继续走 coding 路径兜底
              } catch (err) {
                if (eligible === true) {
                  releaseOnce()
                  throw err
                }
                /* undefined：网络/转换失败 → 继续走 coding 路径兜底 */
              }
            }
          }

          let response = await globalThis.fetch(input, requestInit)

          // 401 + VERIFY_* → 重握手重签一次；再来一次 → 该 origin+凭据永久免签
          // （signing.go sendChatWithSigning 的完整梯子）。
          // ⚠ 重试必须用**清洗后**的 body（requestInit.body），不能回 init.body 原始值 ——
          //   否则第二次起触发短语又回到线上，整请求被内容门拦下。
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
            // 软版本门守卫（dj zcode 0.4.0 的 gate_ack）：官方 4.0.0 之后，
            // 网关对旧版号回 HTTP 200 + {"code":0,"msg":""} —— 200 看起来是成功，
            // 宿主不会重试，客户端只看到空回答。识别成错误让宿主去换号/换模型。
            const gate = await classifyGateAck(response)
            if (gate) {
              releaseOnce()
              if (gate.kind === "reject") {
                // 网关明确拒绝：复用 errorResponse，让 BIZ 表按业务码分档
                return errorResponse(response.status, gate.raw)
              }
              // 空确认包：上游协议异常（不是账号的错、也不是模型不可用），
              // 按 503 可重试吸收，原 200 留在 X-Upstream-Status 里。
              return upstreamError(
                response.status,
                "zcode_empty_gate_ack",
                `${PROVIDER_NAME} 网关返回空确认包（code=0 且无内容）：客户端版本过旧，请把 identity_version 升到官方当前版（当前 ${appVersion}）— ${gate.raw}`,
              )
            }
            // 流式响应：body 还没被消费。并发窗口到「请求发出 + 头部到达」为止 ——
            // 此时该账号的上游并发占用已经成立，宿主读流期间不再压新请求进去
            // 会更保守，但那会把长流当成永久占位（宿主可能拿着流挂几分钟）。
            // 与 Go 版一致：拿到响应就释放（上游并发软限按「发起」计）。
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

/** Fresh retry request: strip V4 artifacts, but keep the trace session it signs. */
function withoutSigningHeaders(headers) {
  const out = { ...headers }
  for (const k of Object.keys(out)) {
    const lower = k.toLowerCase()
    if (lower !== "x-session-id" && INBOUND_SIGNING_HEADERS.includes(lower)) delete out[k]
  }
  return out
}

/**
 * 请求体的两个变换，单次解析、依序执行（dj 的 Go buildChatBody 同序）：
 *   ① scrubPromptObject —— 内容门清洗（防 405+3012）
 *   ② normalizeRoles    —— role 归一（防 GLM 400/1214）
 * 两者都未命中时返回原 body（字节不变）。
 * @param {string|Uint8Array|undefined} body
 * @returns {{ body: string|Uint8Array|undefined, changed: boolean }}
 */
function prepareRequestBody(body) {
  if (typeof body !== "string" && !(body instanceof Uint8Array)) return { body, changed: false }
  const isBytes = body instanceof Uint8Array
  const text = isBytes ? Buffer.from(body).toString("utf8") : body
  /** @type {any} */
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

/** 只有 body 可重放时才能重发。流式 body 重发会得到空请求。 */
function canResend(body) {
  return body === undefined || body === null || typeof body === "string" || body instanceof Uint8Array
}

/** start-plan 账号走 anthropic 网关；我们只做 coding-plan，这里留一个诚实的判据。 */
export function isStartPlan(auth) {
  return planOf(auth) === PLAN_START
}

export const _internals = { headerObject, canResend, INBOUND_SIGNING_HEADERS, BIZ }