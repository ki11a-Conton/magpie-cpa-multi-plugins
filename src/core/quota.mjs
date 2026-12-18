// Quota windows — the input to *both* the card and the smart router's ordering.
//
// Rewritten after `magpie-marvis-free/src/quota.mjs` (MIT, see NOTICE.md), whose
// rules were measured against magpie 0.1.1934 (issue #468). The mechanism, in one
// paragraph:
//
//   · Whether a window has a "share" is decided by `used` alone — *not* by `aside`.
//     A window without `used` is text-only: the card shows `display`, the router
//     skips it, and an account whose windows are all text-only is effectively
//     absent from routing (card says "remaining unknown", account sorts last).
//   · `used` is a *percentage* (0-100, may exceed 100), not a raw count.
//   · `amount` + `limit` is the count form; `used` is derived from them when absent
//     so behaviour is identical on older magpie builds (≥0.1.1934 derives it itself).
//   · A wallet window (`balance`, no limit) has no share but *is* routable.
//   · `aside: true` means "running out does not stop this account": it is drawn but
//     never read by routing, so giving it amount/limit only fabricates a ratio.
//   · Times must be ISO or an epoch; a vendor-shaped string drops the whole window.
//
// All of it is turned into throws here, because none of it raises on its own.

export class QuotaShapeError extends Error {
  constructor(message) {
    super(message)
    this.name = "QuotaShapeError"
  }
}

const TIME_KEYS = ["resetsAt", "runsOutAt", "until"]

/**
 * Vendor time → ISO 8601. Throws instead of guessing.
 * @param {string|number|Date} value
 * @param {string} [field]
 */
export function toIso(value, field = "time") {
  if (value === undefined || value === null) return undefined
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new QuotaShapeError(`${field}: 无效的 Date`)
    return value.toISOString()
  }
  if (typeof value === "number") {
    const ms = value < 1e12 ? value * 1000 : value
    const d = new Date(ms)
    if (Number.isNaN(d.getTime())) throw new QuotaShapeError(`${field}: ${value} 不是有效时间戳`)
    return d.toISOString()
  }
  const s = String(value).trim()
  const direct = Date.parse(s)
  if (!Number.isNaN(direct)) return new Date(direct).toISOString()
  const m = s.match(/^(\d{4})[-/](\d{2})[-/](\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/)
  if (m) {
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] ?? 0))
    if (!Number.isNaN(d.getTime())) return d.toISOString()
  }
  throw new QuotaShapeError(
    `${field}: 无法解析 "${s}" —— magpie 只认 ISO 或时间戳，塞厂商原样格式会让整条窗口被丢掉`,
  )
}

/**
 * One window. Four forms, pick exactly one:
 *   ① share    `used` (0-100)
 *   ② count    `amount` + `limit` (used derived when absent)
 *   ③ wallet   `balance` + `unit`
 *   ④ text     `textOnly: true` + `display`
 * @param {Record<string, any>} w
 */
export function usageWindow(w = {}) {
  const out = {}
  for (const [k, v] of Object.entries(w)) if (v !== undefined && k !== "textOnly") out[k] = v
  for (const k of TIME_KEYS) if (out[k] !== undefined) out[k] = toIso(out[k], k)

  const isWallet = out.balance !== undefined
  const isTextOnly = w.textOnly === true
  const hasShare = out.used !== undefined

  if (out.name === undefined || String(out.name).trim() === "") {
    throw new QuotaShapeError("窗口必须有 name —— 它显示在进度条上方")
  }
  const who = `窗口 "${out.name}"`

  if (isTextOnly) {
    if (hasShare || isWallet || out.amount !== undefined || out.limit !== undefined) {
      throw new QuotaShapeError(
        `${who}: textOnly: true 不能再给 used / balance / amount / limit —— ` +
          `text-only 的意思是「这个窗口没有占比」，混着写读者分不清你是知道还是不知道`,
      )
    }
    if (out.display === undefined || String(out.display).trim() === "") {
      throw new QuotaShapeError(`${who}: textOnly 窗口必须有 display —— 没有占比又没有文字，卡片上只剩一个空标签`)
    }
    return out
  }

  if (out.aside === true && (out.amount !== undefined || out.limit !== undefined)) {
    throw new QuotaShapeError(
      `${who}: aside: true 的窗口不要给 amount/limit —— aside 表示「用光也不停账号」，` +
        `本来没有上限；拿余额当分母算出来永远是「剩余 100%」（看着漂亮、含义是错的）`,
    )
  }

  if (isWallet) {
    if (!Number.isFinite(Number(out.balance))) throw new QuotaShapeError(`${who}: balance 必须是有限数字，收到 ${out.balance}`)
    out.balance = Number(out.balance)
    if (hasShare) throw new QuotaShapeError(`${who}: 钱包型（有 balance）不要再给 used —— magpie 会把它当占比读`)
    if (out.amount !== undefined || out.limit !== undefined) {
      throw new QuotaShapeError(`${who}: 钱包型不要再给 amount/limit —— 余额就是「剩多少」，没有上限可算占比`)
    }
    return finish(out)
  }

  const hasAmount = out.amount !== undefined || out.limit !== undefined
  if (hasAmount) {
    if (out.amount === undefined || out.limit === undefined) {
      throw new QuotaShapeError(
        `${who}: amount 与 limit 必须成对（收到 amount=${out.amount}, limit=${out.limit}）—— 只给一个算不出占比`,
      )
    }
    const amount = Number(out.amount)
    const limit = Number(out.limit)
    if (!Number.isFinite(amount) || !Number.isFinite(limit) || limit <= 0) {
      throw new QuotaShapeError(`${who}: amount/limit 必须是有限数字且 limit > 0（收到 amount=${amount}, limit=${limit}）`)
    }
    out.amount = amount
    out.limit = limit
    if (!hasShare) out.used = Math.round((amount / limit) * 10000) / 100
  }

  if (!Number.isFinite(Number(out.used))) {
    throw new QuotaShapeError(
      `${who}: used 必填（收到 ${out.used}）。没有 used 的窗口是 text-only，路由不会计入它 —— ` +
        `只想上卡片请显式写 textOnly: true；要占比就填 0-100 的有限数字`,
    )
  }
  out.used = Number(out.used)
  return finish(out)
}

function finish(out) {
  if (out.span !== undefined) {
    if (!Number.isInteger(Number(out.span)) || Number(out.span) <= 0) {
      throw new QuotaShapeError(`窗口 "${out.name}": span 是窗口长度（秒），必须是正整数，收到 ${out.span}`)
    }
    out.span = Number(out.span)
  }
  return out
}

/**
 * The `auth.usage()` return value: every window goes through `usageWindow`.
 * When `error` is set the windows may be empty (the host keeps the last values).
 */
export function usage(u = {}) {
  const out = { ...u }
  if (u.windows !== undefined) {
    if (!Array.isArray(u.windows)) throw new QuotaShapeError("usage.windows 必须是数组")
    out.windows = u.windows.map((w) => usageWindow(w))

    // Routing skips aside windows and every window without used/balance. None left
    // means the account does not exist as far as routing is concerned.
    const routable = out.windows.filter((w) => w.aside !== true && (w.used !== undefined || w.balance !== undefined))
    if (out.windows.length > 0 && routable.length === 0) {
      throw new QuotaShapeError(
        "所有窗口都不参与路由（全是 aside: true 或 textOnly）—— 这个账号会在路由页显示「剩余额度未知」，" +
          "而且一律排在已知账号之后。至少留一条带 used 的窗口",
      )
    }
  }
  for (const k of TIME_KEYS) if (out[k] !== undefined) out[k] = toIso(out[k], k)
  if (out.error !== undefined && typeof out.error !== "string") {
    throw new QuotaShapeError("usage.error 必须是字符串（显示在额度窗口的位置）")
  }
  return out
}
