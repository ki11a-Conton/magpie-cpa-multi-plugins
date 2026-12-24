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
  ["qmodel_preview", "qmodel_38max"],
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

export function cpaToUpstreamKey(model) {
  const raw = String(model ?? "").trim()
  if (!raw) return "auto"
  return UPSTREAM_KEYS.get(raw.toLowerCase()) ?? raw
}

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

function latestUserPrompt(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") return messageText(messages[i])
  }
  return ""
}

function latestUserImageParts(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]
    if (m?.role !== "user") continue
    if (!Array.isArray(m.content)) return 0
    return m.content.filter((p) => p && p.type === "image_url").length
  }
  return 0
}

function assistantCarriesToolCalls(message) {
  return Array.isArray(message?.tool_calls) && message.tool_calls.length > 0
}

function isEmptyAssistantBody(message) {
  const content = message?.content
  if (content === undefined || content === null) return true
  if (typeof content === "string") return content.trim() === ""
  if (Array.isArray(content)) return content.length === 0
  return false
}

function normalizeReasoningEffort(value) {
  const v = String(value ?? "").trim().toLowerCase()
  return ["low", "medium", "high", "xhigh", "max"].includes(v) ? v : ""
}

function runeSafePrefix(text, n) {
  const chars = [...String(text ?? "")]
  return chars.length <= n ? String(text) : chars.slice(0, n).join("")
}

const UUID = () => globalThis.crypto.randomUUID()

export function buildQoderBody(request, modelKey, userType, opts = {}) {
  const messages = Array.isArray(request?.messages) ? request.messages : []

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

  const outMessages = messages.map((raw) => {
    if (!raw || typeof raw !== "object") return raw

    const m = { ...raw }

    if (m.role === "assistant" && assistantCarriesToolCalls(m) && isEmptyAssistantBody(m)) {
      m.content = "Calling tools."
    }

    if (m.role === "developer") m.role = "system"
    return m
  })

  const body = {
    request_id: requestId,
    request_set_id: UUID(),
    chat_record_id: requestId,
    stream: true,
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

  if (Array.isArray(request?.tools) && request.tools.length > 0) body.tools = request.tools

  const effort = normalizeReasoningEffort(request?.reasoning_effort)
  if (effort) {
    body.parameters.enable_thinking = true
    body.parameters.reasoning_effort = effort
  }

  return JSON.stringify(body)
}
