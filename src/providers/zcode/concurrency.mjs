const DEFAULT_PER_ACCOUNT = 1
const DEFAULT_WAIT_MS = 60_000

function envInt(name, fallback) {
  const v = String(process.env[name] ?? "").trim()
  if (!v) return fallback
  const n = Number(v)
  if (!Number.isFinite(n) || n < 0) return fallback
  return Math.floor(n)
}

const cfg = {
  get perAccount() {
    return envInt("ZCODE_MAX_CONCURRENCY", DEFAULT_PER_ACCOUNT)
  },
  get waitMs() {
    return envInt("ZCODE_MAX_CONCURRENCY_WAIT", DEFAULT_WAIT_MS / 1000) * 1000
  },
}

export class AccountBusy extends Error {
  constructor() {
    super("zcode: 该账号并发已满（稍后重试或由宿主换号）")
    this.name = "AccountBusy"
    this.accountBusy = true
  }
}

export function accountKeyOf(auth) {
  const uid = String(auth?.metadata?.uid ?? auth?.uid ?? "").trim()
  if (uid) return `uid:${uid}`
  const token = String(auth?.access ?? auth?.key ?? "").trim()
  if (token) return `at:${token}`
  return ""
}

class AccountLimiter {
  constructor() {

    this.slots = new Map()
  }

  slotFor(key) {
    let s = this.slots.get(key)
    if (!s) {
      s = { held: 0, waiters: [] }
      this.slots.set(key, s)
    }
    return s
  }

  tryAcquire(key, capacity) {
    const s = this.slotFor(key)
    if (s.held < capacity) {
      s.held += 1
      return true
    }
    return false
  }

  release(key) {
    const s = this.slots.get(key)
    if (!s || s.held <= 0) return
    s.held -= 1

    const next = s.waiters.shift()
    if (next) next()

    if (s.held === 0 && s.waiters.length === 0) this.slots.delete(key)
  }

  async waitFor(key, capacity, waitMs) {
    const s = this.slotFor(key)
    return new Promise((resolve) => {
      const entry = () => {
        if (s.held < capacity) {
          s.held += 1
          cleanup()
          resolve(true)
        }
      }
      const timer = waitMs > 0 ? setTimeout(() => {
        const i = s.waiters.indexOf(entry)
        if (i >= 0) s.waiters.splice(i, 1)
        cleanup()
        resolve(false)
      }, waitMs) : null
      function cleanup() {
        if (timer) clearTimeout(timer)
      }

      if (s.held < capacity) {
        s.held += 1
        cleanup()
        resolve(true)
        return
      }
      s.waiters.push(entry)
      entry()
    })
  }
}

const limiter = new AccountLimiter()

export async function acquireAccountSlot(auth) {
  const capacity = cfg.perAccount
  if (capacity <= 0) return { ok: true, release: () => {} }
  const key = accountKeyOf(auth)
  if (!key) return { ok: true, release: () => {} }

  if (limiter.tryAcquire(key, capacity)) {
    return { ok: true, release: onceRelease(key) }
  }

  const waitMs = cfg.waitMs
  if (waitMs <= 0) return { ok: false, busy: true }
  const got = await limiter.waitFor(key, capacity, waitMs)
  if (!got) return { ok: false, busy: true }
  return { ok: true, release: onceRelease(key) }
}

function onceRelease(key) {
  let done = false
  return () => {
    if (done) return
    done = true
    limiter.release(key)
  }
}

export function _resetConcurrency() {
  limiter.slots.clear()
}
