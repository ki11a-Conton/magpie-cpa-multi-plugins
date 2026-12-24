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

export function scrubBlockedPhrases(s) {
  let out = String(s ?? "")
  for (const { re, to } of RULES) out = out.replace(re, to)
  return out
}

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

export function scrubPromptObject(json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) return false
  return scrubPromptObjectInPlace(json)
}
