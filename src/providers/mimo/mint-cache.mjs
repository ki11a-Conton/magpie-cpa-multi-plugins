// Ticket memory for the cookie lane.
//
// The host persists a renewal through `auth.refresh`, but a service ticket can die
// *between* renewals; the loader then re-mints in-flight and has nowhere to write the
// result. Keeping it here — keyed by account, never a shared "current" — stops the next
// request from minting again. A mint is two passport round-trips, and a burst of
// requests would otherwise mint once per request and risk the passport's rate limit.
//
// Nothing here is a secret beyond what the account record already holds: the rows are
// the same cookies the credential carries, just fresher.

const TTL_MS = 30 * 60_000

/** @type {Map<string, { at: number, region: string, sid: string, cookies: any[] }>} */
const minted = new Map()

/** Key = account identity. An empty key is a bug upstream, not something to cache. */
function keyOf(cred) {
  // sid is a region/service id shared by every account, never an identity.
  // Accounts without uid deliberately skip the cache rather than share tickets.
  return String(cred?.uid ?? "").trim()
}

export function rememberMint(cred) {
  const key = keyOf(cred)
  if (!key || !Array.isArray(cred?.cookies) || !cred.cookies.length) return
  minted.set(key, { at: Date.now(), region: cred.region ?? "", sid: cred.sid ?? "", cookies: cred.cookies })
}

/** Fold a remembered mint into a credential. No-op when absent or stale. */
export function applyRememberedMint(cred) {
  const key = keyOf(cred)
  if (!key) return cred
  const hit = minted.get(key)
  if (!hit) return cred
  if (Date.now() - hit.at > TTL_MS) {
    minted.delete(key)
    return cred
  }
  cred.cookies = hit.cookies
  cred.region = hit.region || cred.region
  cred.sid = hit.sid || cred.sid
  return cred
}

export function forgetMint(cred) {
  minted.delete(keyOf(cred))
}

/** Test seam: drop everything. */
export function clearMints() {
  minted.clear()
}