const TTL_MS = 30 * 60_000

const minted = new Map()

function keyOf(cred) {

  return String(cred?.uid ?? "").trim()
}

export function rememberMint(cred) {
  const key = keyOf(cred)
  if (!key || !Array.isArray(cred?.cookies) || !cred.cookies.length) return
  minted.set(key, { at: Date.now(), region: cred.region ?? "", sid: cred.sid ?? "", cookies: cred.cookies })
}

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

export function clearMints() {
  minted.clear()
}