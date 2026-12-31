const DEFAULT_MIN_GAP_MS = 1200
const DEFAULT_MAX_HOLD_MS = 600_000

function envNumber(name, fallback) {
  const raw = process.env[name]
  if (raw === undefined || raw === "") return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

const policy = {
  minGapMs: envNumber("CPA_WORKBUDDY_MIN_GAP_MS", DEFAULT_MIN_GAP_MS),
  maxHoldMs: envNumber("CPA_WORKBUDDY_THROTTLE_MAX_HOLD_MS", DEFAULT_MAX_HOLD_MS),
  enabled: process.env.CPA_WORKBUDDY_THROTTLE !== "0" && !process.env.NODE_TEST_CONTEXT,
}

const queues = new Map()

function sleepAbortable(ms, signal) {
  if (!(ms > 0)) return Promise.resolve()
  return new Promise((resolve) => {
    const t = setTimeout(done, ms)
    signal?.addEventListener?.("abort", done, { once: true })
    function done() {
      clearTimeout(t)
      signal?.removeEventListener?.("abort", done)
      resolve()
    }
  })
}

function whenAborted(signal) {
  return new Promise((resolve) => {
    if (!signal) return
    if (signal.aborted) return resolve()
    signal.addEventListener?.("abort", () => resolve(), { once: true })
  })
}

export function throttlePolicy() {
  return { ...policy }
}

export async function acquireAccountSlot(uid, signal) {
  if (!policy.enabled) return null
  const key = String(uid || "anonymous")
  let q = queues.get(key)
  if (!q) {
    q = { tail: Promise.resolve(), lastStartAt: 0 }
    queues.set(key, q)
  }
  let releaseGate
  const gate = new Promise((resolve) => {
    releaseGate = resolve
  })
  const prev = q.tail
  q.tail = prev.then(() => gate)

  let settled = false
  const finish = () => {
    if (settled) return
    settled = true
    releaseGate()
  }

  await Promise.race([prev, whenAborted(signal)])
  if (signal?.aborted) {
    finish()
    throw signal.reason ?? new Error("aborted")
  }
  const waitMs = q.lastStartAt + policy.minGapMs - Date.now()
  if (waitMs > 0) await sleepAbortable(waitMs, signal)
  if (signal?.aborted) {
    finish()
    throw signal.reason ?? new Error("aborted")
  }
  q.lastStartAt = Date.now()

  let holdTimer = null
  if (policy.maxHoldMs > 0) {
    holdTimer = setTimeout(finish, policy.maxHoldMs)
    holdTimer.unref?.()
  }
  return function release() {
    if (holdTimer) {
      clearTimeout(holdTimer)
      holdTimer = null
    }
    finish()
  }
}

export function holdResponse(resp, release) {
  if (!resp || !resp.body || typeof resp.body.getReader !== "function") {
    release()
    return resp
  }
  const reader = resp.body.getReader()
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          release()
          controller.close()
          return
        }
        controller.enqueue(value)
      } catch (err) {
        release()
        controller.error(err)
      }
    },
    cancel(reason) {
      release()
      try {
        return Promise.resolve(reader.cancel(reason)).catch(() => {})
      } catch {
        return undefined
      }
    },
  })
  return new Response(stream, { status: resp.status, statusText: resp.statusText, headers: resp.headers })
}

export const _internals = {
  reset() {
    queues.clear()
  },
  setPolicy(patch = {}) {
    if (Number.isFinite(patch.minGapMs)) policy.minGapMs = patch.minGapMs
    if (Number.isFinite(patch.maxHoldMs)) policy.maxHoldMs = patch.maxHoldMs
    if (typeof patch.enabled === "boolean") policy.enabled = patch.enabled
  },
  pending(u0) {
    return queues.size
  },
}
