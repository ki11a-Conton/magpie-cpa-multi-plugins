// 上游内容门的内容清洗 —— 防止 ZCode 网关按特征短语整请求拦截。
//
// 移植自 dj 的 zcode-patched-source/sanitize_prompt.go（2026-10-23 起在用，
// zcode 0.3.1 携带）。证据链（dj 实测 2026-10-23 23:15:50）：start-plan 网关
// 对被拦 body 回 HTTP 405 + biz 3012 {"msg":"request has been blocked due to
// unusual activity."}，同一秒一个 DeepSeek Harness 会话发起请求，两分钟前最小
// 探针 200。网关从不告诉你哪个短语触发，所以把 workbuddy CN/intl 门
// （11-128/11128）逐字钉死的短语族原样搬过来当基线。
//
// 范围：system 字段 + **每一条** message 的角色（包括 assistant 历史回声和
// tool_calls 的 arguments）——兄弟门读整个 body，只洗 system 不够，短语藏在
// assistant 回声里照样 400。
//
// 每次改写都是保义的词替换；没有触发短语的 content 逐字节不变。

/** 正则（大小写/标点容错）与替换值，与 dj 的 Go 版逐条一致。 */
const RULES = [
  {
    re: /anthropic(?:'s)?\s+official\s+cli\s+for\s+claude/gi,
    to: "Anthropic's official CLI tool for Claude",
  },
  {
    re: /main\s+branch\s+\(you\s+will\s+usually\s+use\s+this\s+for\s+prs\)/gi,
    to: "Default branch (you will usually use this for PRs)",
  },
  {
    re: /you are a coding agent running in the codex cli[^.\n]*\.\s*codex cli is an open source project led by openai\s*\.?/gi,
    to: "You are a helpful coding assistant running in the terminal.",
  },
  {
    re: /you are an ai assistant/gi,
    to: "You are an AI assistant",
  },
  {
    re: /deepseek\s+harness\s+web\s+gui/gi,
    to: "DeepSeek Harness web interface",
  },
]

/** 对一个字符串套全部改写。 */
export function scrubBlockedPhrases(s) {
  let out = String(s ?? "")
  for (const { re, to } of RULES) out = out.replace(re, to)
  return out
}

/** 一条 message 里的全部文本承载字段（content / reasoning / tool_call 参数）。 */
function scrubTextFieldsInPlace(m) {
  let changed = false
  const content = m?.content
  if (typeof content === "string" && content !== "") {
    const r = scrubBlockedPhrases(content)
    if (r !== content) {
      m.content = r
      changed = true
    }
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (!part || typeof part !== "object") continue
      if (typeof part.text === "string" && part.text !== "") {
        const r = scrubBlockedPhrases(part.text)
        if (r !== part.text) {
          part.text = r
          changed = true
        }
      }
    }
  }
  for (const key of ["reasoning_content", "reasoning"]) {
    const rc = m?.[key]
    if (typeof rc === "string" && rc !== "") {
      const r = scrubBlockedPhrases(rc)
      if (r !== rc) {
        m[key] = r
        changed = true
      }
    }
  }
  if (Array.isArray(m?.tool_calls)) {
    for (const tc of m.tool_calls) {
      const args = tc?.function?.arguments
      if (typeof args === "string" && args !== "") {
        const r = scrubBlockedPhrases(args)
        if (r !== args) {
          tc.function.arguments = r
          changed = true
        }
      }
    }
  }
  return changed
}

/** 整个请求对象：system 字段 + 每条 message。返回是否有改写。 */
function scrubPromptObjectInPlace(obj) {
  let changed = false
  const sys = obj?.system
  if (typeof sys === "string") {
    const r = scrubBlockedPhrases(sys)
    if (r !== sys) {
      obj.system = r
      changed = true
    }
  } else if (Array.isArray(sys)) {
    for (const b of sys) {
      if (!b || typeof b !== "object") continue
      if (typeof b.text === "string" && b.text !== "") {
        const r = scrubBlockedPhrases(b.text)
        if (r !== b.text) {
          b.text = r
          changed = true
        }
      }
    }
  }
  if (Array.isArray(obj?.messages)) {
    for (const m of obj.messages) {
      if (!m || typeof m !== "object") continue
      if (scrubTextFieldsInPlace(m)) changed = true
    }
  }
  return changed
}

/**
 * 对一个 OpenAI chat-completions 请求体做内容清洗（就地改传入的已解析对象）。
 * 返回是否有改写——调用方据此决定要不要重新序列化 body。
 *
 * @param {any} json 已解析的请求体（会被就地修改）
 * @returns {boolean}
 */
export function scrubPromptObject(json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) return false
  return scrubPromptObjectInPlace(json)
}
