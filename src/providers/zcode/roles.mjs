// 请求体的 role 归一 —— GLM 400/1214 "Incorrect role information" 的预防。
//
// 移植自 dj 2026-11-21 的 zcode-patched-source/executor.go normalizeOpenAIRoles
// （zcode 0.3.1 的修复，zcode_role_normalize_test.go 是它的原始测试）。
//
// 背景：coding-plan 的 OpenAI 兼容路径把 messages **原样**透传给 GLM，而 GLM 只认
// system/user/assistant/tool 四个角色。两个真实来源会让它回 400 code 1214：
//   1. `developer` —— OpenAI 对 system 的新别名，部分推理客户端（o1+/gpt-5 时代）
//      会把 system 转成 developer 发出来
//   2. 孤儿 `tool` —— 没有 tool_call_id 的 tool 轮没法作为 tool 消息发出，GLM 拒收
// 另外空 role / 未知 role 也归一成 user（GLM 同样按 role 信息错误拒）。
//
// 与 dj 实现的差异：dj 的 executor 在 buildChatBody 里做（CPA 的 executor 边界），
// 我们在 loader.fetch 里做（magpie 的请求边界）；归一规则与测试用例逐条一致。

/** GLM 认的四个角色；其余一律归一。 */
const LEGAL_ROLES = new Set(["system", "user", "assistant", "tool"])

/**
 * 归一 messages 里的 role。返回 { messages, changed }。
 *
 * 与 dj 的 Go 实现一致的判定语义：switch 在 `ToLower(TrimSpace(role))` 上匹配，
 * 所以 `SYSTEM` / ` Developer ` 都能命中合法分支；命中合法分支时**原样保留**
 * （不重写 role 字符串本身，序列化字节不变），只有落到改写分支才动 role。
 *
 * 特例：孤儿 tool（role=tool 但没有 tool_call_id）虽然角色字面量合法，
 * 形状上无法作为 tool 消息发出，退化成 user。
 *
 * 未发生任何改写时 `messages` 是**原数组引用**（调用方据此跳过 body 重写）。
 *
 * @param {any[]} messages 客户端发来的 messages 数组（已解析的 JSON）
 * @returns {{ messages: any[], changed: boolean }}
 */
export function normalizeRoles(messages) {
  if (!Array.isArray(messages)) return { messages, changed: false }
  let changed = false
  const out = messages.map((raw, index) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw
    const role = String(raw.role ?? "").trim().toLowerCase()

    // 孤儿 tool：role 是 tool 但没有 tool_call_id —— GLM 拒收，退化成 user。
    // 这个检查要在「合法角色原样保留」之前做：role:"tool" 本身合法，但形状不合法。
    if (role === "tool") {
      const hasId = String(raw.tool_call_id ?? raw.toolCallId ?? "").trim() !== ""
      if (!hasId) {
        changed = true
        return { ...raw, role: "user" }
      }
      return raw // 有 id 的合法 tool 轮，原样保留
    }

    // 其余已知合法角色原样保留（引用不变，JSON 序列化字节不变）
    if (LEGAL_ROLES.has(role)) return raw

    /** @type {any} */
    const m = { ...raw }
    switch (role) {
      case "developer":
        // OpenAI 对 system 的新别名
        m.role = "system"
        break
      case "":
      default:
        // 空 role / 未知角色 → user（GLM 对未知角色按 role 信息错误拒）
        m.role = "user"
        break
    }
    changed = true
    return m
  })
  // 没有任何改写时返回原数组引用：调用方（loader）只在 changed 时才重写 body，
  // 但纯函数语义上「未改变」就该原样返回，也让测试能断言字节不变。
  return changed ? { messages: out, changed } : { messages, changed: false }
}

/**
 * 就地归一一个 chat 请求体的 messages 字段。
 * @param {string|Uint8Array} body 原始请求体
 * @returns {{ body: string|Uint8Array, changed: boolean }}
 */
export function normalizeRequestBody(body) {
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
  if (!Array.isArray(json.messages) || json.messages.length === 0) return { body, changed: false }

  const { messages, changed } = normalizeRoles(json.messages)
  if (!changed) return { body, changed: false }

  json.messages = messages
  const next = JSON.stringify(json)
  return { body: isBytes ? Buffer.from(next, "utf8") : next, changed: true }
}
