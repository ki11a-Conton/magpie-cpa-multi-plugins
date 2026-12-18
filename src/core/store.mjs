// On-disk store for per-account data (cookies, device identity, model snapshots).
//
// Two hard rules:
//   1. the file name carries the account — the host serves every account from one
//      process, so a shared file means two accounts overwrite each other (HOOKS 坑 16)
//   2. writes are atomic — a half-written file is indistinguishable from a corrupt one
//      and the symptom ("logged in but shows nothing") has no error attached

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

/**
 * Base directory for plugin state.
 *
 * `CPA_MULTI_CACHE_DIR` overrides it: tests (and anyone debugging) must be able to
 * point the store at a temp dir instead of writing into the real `~/.cache/magpie` —
 * a test that pollutes the machine's cache is a bug, not a side effect.
 */
export function cacheRoot() {
  const override = String(process.env.CPA_MULTI_CACHE_DIR ?? "").trim()
  if (override) return override
  return join(homedir(), ".cache", "magpie")
}

/** `{cacheRoot()}/<parts…>`, created on demand. */
export function cacheDir(...parts) {
  const dir = join(cacheRoot(), ...parts.filter((p) => p !== undefined && p !== null && p !== ""))
  mkdirSync(dir, { recursive: true })
  return dir
}

/** Read JSON, returning `fallback` for a missing or unparsable file. */
export function readJson(file, fallback = undefined) {
  try {
    if (!existsSync(file)) return fallback
    const text = readFileSync(file, "utf8")
    if (!text.trim()) return fallback
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

/** Write JSON atomically (tmp file + rename on the same directory). */
export function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`
  try {
    mkdirSync(join(file, ".."), { recursive: true })
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 })
    renameSync(tmp, file)
  } catch (err) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp)
    } catch {
      /* nothing to clean */
    }
    throw err
  }
  return file
}

/** Filesystem-safe, still readable, collision-resistant account key. */
export function accountKey(accountId) {
  const raw = String(accountId ?? "").trim() || "anon"
  const safe = raw.replace(/[^\p{L}\p{N}._@-]+/gu, "_").slice(0, 48)
  if (safe === raw.slice(0, 48)) return safe
  const digest = createHash("sha1").update(raw).digest("hex").slice(0, 8)
  return `${safe}__${digest}`
}

/** `<ns>-<provider>__<account>.<kind>.json` under `~/.cache/magpie`. */
export function accountFile(ns, provider, accountId, kind) {
  const dir = cacheDir()
  return join(dir, `${ns}-${provider}__${accountKey(accountId)}.${kind}.json`)
}
