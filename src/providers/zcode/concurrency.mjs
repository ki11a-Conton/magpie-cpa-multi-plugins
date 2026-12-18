// 每账号并发上限 —— ZCode 套餐端有并发的软上限（上游 3008-3010 家族），
// 同一账号同时跑太多请求会被拒/掉速。
//
// 移植自 dj 2026-11-21 的 zcode-patched-source/concurrency.go（zcode 0.3.2，
// 配置默认每号 2 并发 + 60s 排队）。**magpie 里默认 1**：宿主自己会做跨账号的
// 故障转移，插件这层收紧到 1 并发等于「这个账号同时只跑一个请求」，打满了让
// 宿主去换下一个号——这正是 dj 把它改成每号 1 并发的意图。
//
// 设计要点（与 Go 版一致）：
//   - 计数按**账号**（uid，退化为 access token 指纹），不是全局
//   - 等待有上限（默认 60s）：等太久说明账号真的被打满，返回 busy 错误 ——
//     宿主把它当瞬时失败换号重试，而不是给账号记冷却
//   - release 幂等：流式路径与 defer 都可能调用，用 once 兜住
//   - perAccount<=0 表示不限流（直通）
//
// 配置：环境变量 ZCODE_MAX_CONCURRENCY / ZCODE_MAX_CONCURRENCY_WAIT（秒）。
// magpie 插件没有 config.yaml，环境变量是唯一的运维入口。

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

/** busy 错误：故意不带 status —— 宿主按瞬时失败换号，账号不记冷却。 */
export class AccountBusy extends Error {
  constructor() {
    super("zcode: 该账号并发已满（稍后重试或由宿主换号）")
    this.name = "AccountBusy"
    this.accountBusy = true
  }
}

/** 账号标识：优先 uid，退化到 access token（两者都不会跨账号重复）。 */
export function accountKeyOf(auth) {
  const uid = String(auth?.metadata?.uid ?? auth?.uid ?? "").trim()
  if (uid) return `uid:${uid}`
  const token = String(auth?.access ?? auth?.key ?? "").trim()
  if (token) return `at:${token}`
  return ""
}

/**
 * 每账号一个计数器的信号量集合。
 * 简化自 Go 的 buffered channel：拿不到槽时按 wait 决定排队（轮询 + 事件）或立刻 busy。
 */
class AccountLimiter {
  constructor() {
    /** @type {Map<string, { held: number, waiters: (() => void)[] }>} */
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

  /** 尝试立刻拿一个槽。 */
  tryAcquire(key, capacity) {
    const s = this.slotFor(key)
    if (s.held < capacity) {
      s.held += 1
      return true
    }
    return false
  }

  /** 释放（幂等由调用方的 once 保证；这里只做减法与唤醒）。 */
  release(key) {
    const s = this.slots.get(key)
    if (!s || s.held <= 0) return
    s.held -= 1
    // 唤醒一个等待者（它自己会重新检查容量）
    const next = s.waiters.shift()
    if (next) next()
    // 账号完全空闲时清掉表项，防长时间运行累积
    if (s.held === 0 && s.waiters.length === 0) this.slots.delete(key)
  }

  /** 排队等待一个槽（带超时）。返回 true=拿到，false=超时。 */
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
      // 先再试一次（可能在排入队列前槽已空出）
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

/**
 * 申请一个并发槽。
 * @param {any} auth magpie 账号对象
 * @returns {Promise<{ ok: true, release: () => void } | { ok: false, busy: true }>}
 */
export async function acquireAccountSlot(auth) {
  const capacity = cfg.perAccount
  if (capacity <= 0) return { ok: true, release: () => {} }
  const key = accountKeyOf(auth)
  if (!key) return { ok: true, release: () => {} }

  // 快路径
  if (limiter.tryAcquire(key, capacity)) {
    return { ok: true, release: onceRelease(key) }
  }

  // 排队或立刻 busy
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

/** 测试用：清空全部状态。 */
export function _resetConcurrency() {
  limiter.slots.clear()
}

export const _internals = { limiter, cfg }
