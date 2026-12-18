// Single-flight for one-time refresh tokens.
//
// Several requests can notice an expiring token at the same moment. A vendor that
// spends a refresh token once (CodeBuddy, Qoder, …) then sees the same token twice
// and revokes the session — the user's symptom is "signed out at random", and the
// plugin logs nothing (HOOKS 二 · 坑 7).
//
// Same shape as the reference implementation: same key joins one in-flight call,
// a success is replayed for a short window (so a burst of requests reuses the new
// token instead of racing for it), a failure is never replayed.

/**
 * @param {{ replayMs?: number, now?: () => number }} [opts]
 */
export function createRefreshLock(opts = {}) {
  const replayMs = opts.replayMs ?? 60_000
  const now = opts.now ?? Date.now
  /** @type {Map<string, Promise<any>>} */
  const inflight = new Map()
  /** @type {Map<string, { at: number, value: any }>} */
  const done = new Map()

  /**
   * @template T
   * @param {string} key credential identity — never a module-level constant
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async function run(key, fn) {
    const k = String(key ?? "")
    if (!k) throw new Error("createRefreshLock.run: key required")

    const hit = done.get(k)
    if (hit && now() - hit.at < replayMs) return hit.value
    if (hit) done.delete(k)

    const pending = inflight.get(k)
    if (pending) return pending

    const p = (async () => {
      try {
        const value = await fn()
        done.set(k, { at: now(), value })
        return value
      } catch (err) {
        done.delete(k)
        throw err
      } finally {
        inflight.delete(k)
      }
    })()
    inflight.set(k, p)
    return p
  }

  function clear(key) {
    const k = String(key ?? "")
    inflight.delete(k)
    done.delete(k)
  }

  function sweep() {
    const t = now()
    for (const [k, v] of done) if (t - v.at >= replayMs) done.delete(k)
  }

  return { run, clear, sweep, size: () => inflight.size + done.size }
}
