// 上游 code 115：agent 配额耗尽（agent_limit.go 的 JS 移植，2026-11-19）。
//
// 载荷实测形如：
//   {"code":"115","message":"{\"agentLimitResetTime\":1796288566216}"}
// agentLimitResetTime 是毫秒时间戳（下一次配额重置）。115 是终端错误——
// 等待/重试无用，直到重置时间；与 10605（可重试的资源排队）不同。

const RE_AGENT_LIMIT_CODE = /"code"\s*:\s*"?115"?(?:\s*[,}])/
const RE_AGENT_LIMIT_RESET = /\\*"agentLimitResetTime\\*"\s*:\s*"?(\d{10,16})"?/

/** @param {string} body */
export function parseAgentLimit(body) {
  const s = String(body ?? "")
  if (!s || !RE_AGENT_LIMIT_CODE.test(s)) return null
  let resetAt = 0
  const m = s.match(RE_AGENT_LIMIT_RESET)
  if (m) {
    const ms = Number(m[1])
    if (Number.isFinite(ms) && ms > 0) {
      const t = new Date(ms)
      // 合理性检查：2015 之后、10 年之内
      if (t.getTime() > Date.UTC(2015, 0, 1) && t.getTime() < Date.now() + 10 * 365 * 86400_000) {
        resetAt = ms
      }
    }
  }
  return { resetAt, raw: s.slice(0, 240) }
}

/** 把重置时刻渲染成中文（UTC+8）。 */
function formatReset(ms) {
  const d = new Date(ms + 8 * 3600_000)
  const p = (n) => String(n).padStart(2, "0")
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(
    d.getUTCMinutes(),
  )}:${p(d.getUTCSeconds())}`
}

function remaining(ms) {
  const left = ms - Date.now()
  if (left <= 0) return "已到期"
  const days = Math.floor(left / 86400_000)
  const hours = Math.floor((left % 86400_000) / 3600_000)
  if (days > 0) return `${days}天${hours}小时`
  const mins = Math.floor((left % 3600_000) / 60_000)
  return `${hours}小时${mins}分钟`
}

/** 人类可读的 115 错误文案。 */
export function agentLimitMessage(limit) {
  if (!limit || !limit.resetAt) {
    return "Qoder agent 限额已用尽（上游 code 115，未给出重置时间）：该账号的 agent 配额耗尽，重试无用，请等待配额重置或更换账号。"
  }
  return `Qoder agent 限额已用尽（上游 code 115）：该账号的 agent 配额耗尽，将于 ${formatReset(limit.resetAt)} 重置（还剩 ${remaining(
    limit.resetAt,
  )}），重试无用。`
}

/** 冷却时长（毫秒）：到重置时刻（上限 30 天）；缺省 1 小时。 */
export function agentLimitCooldown(limit) {
  if (!limit || !limit.resetAt) return 3600_000
  const d = limit.resetAt - Date.now()
  if (d <= 0) return 60_000
  return Math.min(d, 30 * 86400_000)
}
