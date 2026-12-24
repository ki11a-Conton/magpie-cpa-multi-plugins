import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export function cacheRoot() {
  const override = String(process.env.CPA_MULTI_CACHE_DIR ?? "").trim()
  if (override) return override
  return join(homedir(), ".cache", "magpie")
}

export function cacheDir(...parts) {
  const dir = join(cacheRoot(), ...parts.filter((p) => p !== undefined && p !== null && p !== ""))
  mkdirSync(dir, { recursive: true })
  return dir
}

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

    }
    throw err
  }
  return file
}

export function accountKey(accountId) {
  const raw = String(accountId ?? "").trim() || "anon"
  const safe = raw.replace(/[^\p{L}\p{N}._@-]+/gu, "_").slice(0, 48)
  if (safe === raw.slice(0, 48)) return safe
  const digest = createHash("sha1").update(raw).digest("hex").slice(0, 8)
  return `${safe}__${digest}`
}
