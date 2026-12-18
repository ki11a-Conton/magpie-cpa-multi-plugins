// OpenAI chat.completions → Qoder `agent_chat_generation` 请求体。
//
// 移植自 upstream/cpa-multi-plugins/plugins/qoder/body.go。
//
// ⚠ 这里有一个**故意的偏离**，写在最前面：「模板模式」不移植。
//   源里的 baseprompt.json 带一段 ~10K token 的模板 system prompt + 14 个模板
//   tools，只在客户端**没带** system 消息时才用（body.go:346-372）。源自己的
//   注释写明上游已验过两者都不是必需：走 slim 路径时 prompt_tokens 从 ~10K
//   降到 ~60。为了这 10K 的差异把 59KB 模板塞进插件、再维护「模板里的字段别
//   写错」没有任何收益，所以这里**永远走 slim**：客户端带什么就发什么。
//   代价只有一个：客户端完全不发 system/工具时，模型少了那套 Qoder 预设人设。
//   这在 magpie 里不会发生（每个客户端都会发 system），PORT.md 有记录。

/** CPA 模型名 → 上游模型键（body.go cpaToUpstreamKey）。 */
const UPSTREAM_KEYS = new Map([
  ["qoder-auto", "auto"],
  ["auto", "auto"],
  ["qoder-ultimate", "ultimate"],
  ["ultimate", "ultimate"],
  ["qoder-performance", "performance"],
  ["performance", "performance"],
  ["qoder-efficient", "efficient"],
  ["efficient", "efficient"],
  ["qwen3.8-max", "qmodel_38max"],
  ["qwen3.8-max-preview", "qmodel_38max"],
  ["qmodel_38max", "qmodel_38max"],
  ["qmodel_preview", "qmodel_38max"], // 0.12 之前的退役键
  ["qwen3.8-flash", "qfmodel"],
  ["qfmodel", "qfmodel"],
  ["qwen3.7-max", "qmodel_latest"],
  ["qmodel_latest", "qmodel_latest"],
  ["qwen3.7-plus", "qmodel"],
  ["qmodel", "qmodel"],
  ["qwen3.6-flash", "q36fmodel"],
  ["q36fmodel", "q36fmodel"],
  ["deepseek-v4-pro", "dmodel"],
  ["dmodel", "dmodel"],
  ["deepseek-flash", "dfmodel"],
  ["deepseek-v4-flash", "dfmodel"],
  ["dfmodel", "dfmodel"],
  // GLM-5.3；gm51model（GLM-5.2）上游已退役，别名仍映射到 gmodel
  ["glm-5.3", "gmodel"],
  ["glm-5.2", "gmodel"],
  ["gmodel", "gmodel"],
  ["gm51model", "gmodel"],
  ["glm-5.3-flash", "gfmodel"],
  ["gfmodel", "gfmodel"],
  ["kimi-k3", "kmodel_latest"],
  ["kmodel_latest", "kmodel_latest"],
  ["kimi-k2.8-preview", "kmodel"],
  ["kimi-k2.7-code", "kmodel"],
  ["kmodel", "kmodel"],
  ["minimax-m3", "mmodel"],
  ["minimax-m2.7", "mmodel"],
  ["mmodel", "mmodel"],
])

/**
 * 人类别名 → 上游键。未知名字**原样透传**：上游对不认识的键会静默路由到 auto
 * （body.go:28-29 的注释），透传比编一个默认值更诚实。
 * @param {unknown} model
 * @returns {string}
 */
export function cpaToUpstreamKey(model) {
  const raw = String(model ?? "").trim()
  if (!raw) return "auto"
  return UPSTREAM_KEYS.get(raw.toLowerCase()) ?? raw
}

/** 从一条消息里取纯文本（结构化 content 取 text 部分拼接）。 */
function messageText(message) {
  const content = message?.content
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((p) => (p && typeof p === "object" && typeof p.text === "string" ? p.text : ""))
      .filter(Boolean)
      .join("\n")
  }
  return ""
}

/** 最后一条 user 消息的文本。 */
function latestUserPrompt(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") return messageText(messages[i])
  }
  return ""
}

/** 最后一条 user 消息里的 image_url 片段数（只看最新一条，历史不算）。 */
function latestUserImageParts(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]
    if (m?.role !== "user") continue
    if (!Array.isArray(m.content)) return 0
    return m.content.filter((p) => p && p.type === "image_url").length
  }
  return 0
}

/** assistant 消息是否带非空 tool_calls。 */
function assistantCarriesToolCalls(message) {
  return Array.isArray(message?.tool_calls) && message.tool_calls.length > 0
}

/** assistant 的 content 是否「什么都没带」（缺失 / null / 空串 / 空片段数组）。 */
function isEmptyAssistantBody(message) {
  const content = message?.content
  if (content === undefined || content === null) return true
  if (typeof content === "string") return content.trim() === ""
  if (Array.isArray(content)) return content.length === 0
  return false
}

/**
 * reasoning_effort 白名单（body.go normalizeReasoningEffort）。
 * 显式保留 high / max / xhigh —— 上游目录对每个模型广告的档位不同，砍掉会让
 * 用户的档位静默回落到上游默认值。
 */
function normalizeReasoningEffort(value) {
  const v = String(value ?? "").trim().toLowerCase()
  return ["low", "medium", "high", "xhigh", "max"].includes(v) ? v : ""
}

/** 按 rune（码点）截断，不切坏 UTF-8（body.go runeSafePrefix）。 */
function runeSafePrefix(text, n) {
  const chars = [...String(text ?? "")]
  return chars.length <= n ? String(text) : chars.slice(0, n).join("")
}

const UUID = () => globalThis.crypto.randomUUID()

/**
 * 构造上游请求体。
 *
 * @param {any} request 客户端发来的 OpenAI 请求体
 * @param {string} modelKey 上游模型键（已过 cpaToUpstreamKey）
 * @param {string} userType COSY 身份里的 user_type（aliyun_user_type）
 * @param {{ now?: number }} [opts]
 * @returns {string} 紧凑 JSON（**尚未** qoderEncode）
 * @throws {Error} 图像输入 / 没有 user 消息 —— 都是请求形状问题，不是账号问题
 */
export function buildQoderBody(request, modelKey, userType, opts = {}) {
  const messages = Array.isArray(request?.messages) ? request.messages : []

  // 上游 agent_chat_generation 的 body 里没有图像字段：纯图与图文混排都会失败，
  // 而且「静默丢掉图片、模型当作看过了」比直接报错更糟（body.go:288-303）。
  const images = latestUserImageParts(messages)
  if (images > 0) {
    throw new Error(
      `Qoder 通道不支持图像输入：上游 agent_chat_generation 请求体没有图像字段，` +
        `最新用户消息里的 ${images} 个 image_url 片段无法转发。请把视觉请求路由到支持图像输入的提供商。`,
    )
  }

  const prompt = latestUserPrompt(messages)
  if (!prompt) throw new Error("请求里没有 user 消息（上游需要 chat_context.text）")

  const now = opts.now ?? Date.now()
  const requestId = UUID()

  // messages：客户端原样透传，只做两处上游会拒绝的修正（都在副本上做）
  const outMessages = messages.map((raw) => {
    if (!raw || typeof raw !== "object") return raw
    /** @type {any} */
    const m = { ...raw }
    // 上游会丢弃「content 为空但带 tool_calls」的 assistant 轮，导致后面那条
    // tool 结果变成孤儿（"Messages with role 'tool' must be a response to a
    // preceding message with 'tool_calls'"）。
    if (m.role === "assistant" && assistantCarriesToolCalls(m) && isEmptyAssistantBody(m)) {
      m.content = "Calling tools."
    }
    // OpenAI 的 developer 角色（o1+/gpt-5 时代）上游不认，等价于 system。
    if (m.role === "developer") m.role = "system"
    return m
  })

  /** @type {Record<string, any>} */
  const body = {
    request_id: requestId,
    request_set_id: UUID(),
    chat_record_id: requestId,
    stream: true, // 上游只有流式；非流式由 loader 本地聚合
    chat_task: "FREE_INPUT",
    chat_context: {
      chatPrompt: "",
      extra: {
        context: [],
        modelConfig: { is_reasoning: true, key: modelKey },
        originalContent: { type: "text", text: prompt },
      },
      features: [],
      imageUrls: null,
      text: { type: "text", text: prompt },
    },
    image_urls: null,
    is_reply: true,
    is_retry: false,
    session_id: UUID(),
    code_language: "",
    source: 1,
    version: "3",
    chat_prompt: "",
    parameters: { max_tokens: 32_768 },
    aliyun_user_type: String(userType ?? ""),
    session_type: "qodercli",
    agent_id: "agent_common",
    task_id: "common",
    model_config: {
      key: modelKey,
      display_name: modelKey,
      model: "",
      format: "openai",
      is_vl: false,
      // source="system" 才是真正的 reasoning 触发点：没有它上游不会流式返回
      // reasoning_content（body.go:317-328）。
      is_reasoning: true,
      api_key: "",
      url: "",
      source: "system",
      max_input_tokens: 180_000,
    },
    messages: outMessages,
    business: {
      product: "cli",
      version: "0.1.43",
      type: "agent",
      id: UUID(),
      name: runeSafePrefix(prompt, 30),
      begin_at: now,
      stage: "start",
    },
  }

  // 客户端 tools 优先；模板 tools 不参与（slim 路径）
  if (Array.isArray(request?.tools) && request.tools.length > 0) body.tools = request.tools

  // 推理档位：只在客户端给了合法值时注入，否则保留上游默认
  const effort = normalizeReasoningEffort(request?.reasoning_effort)
  if (effort) {
    body.parameters.enable_thinking = true
    body.parameters.reasoning_effort = effort
  }

  return JSON.stringify(body)
}

/** 供测试引用。 */
export const _internals = { UPSTREAM_KEYS, messageText, latestUserPrompt, latestUserImageParts, normalizeReasoningEffort, runeSafePrefix }