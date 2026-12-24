export function createRefreshLock(opts = {}) {
  const replayMs = opts.replayMs ?? 60_000
  const now = opts.now ?? Date.now

  const inflight = new Map()

  const done = new Map()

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
