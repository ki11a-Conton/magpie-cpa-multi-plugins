import { existsSync } from "node:fs"
import { turingSearchPaths, turingStatus } from "../src/providers/workbuddy/turing.mjs"

console.log("platform:", process.platform, process.arch)
console.log("runtime:", typeof Bun !== "undefined" ? `bun ${Bun.version}` : `node ${process.versions.node}`)
for (const k of ["LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "CPA_WORKBUDDY_DIR", "CPA_WORKBUDDY_TURING_FAIL_OPEN"]) {
  console.log(`env ${k} =`, process.env[k] ?? "")
}
let st
try {
  st = turingStatus()
} catch (err) {
  st = { error: String(err?.message ?? err) }
}
console.log("turingStatus:", JSON.stringify(st, null, 1))
console.log("\nsearched paths:")
for (const p of turingSearchPaths()) console.log(existsSync(p) ? "  EXISTS " : "  absent ", p)
