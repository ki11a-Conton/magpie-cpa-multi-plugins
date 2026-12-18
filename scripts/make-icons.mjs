#!/usr/bin/env node
// Generate the package's icons as self-contained data URIs.
//
// Why generated marks instead of vendor logos:
//   · the icon repo the ported plugins pointed at carries two files, so `Trae.png`
//     is a dead URL — a card that 404s is worse than a card with a mark
//   · no network dependency, no per-render fetch, no trademark confusion: these are
//     our own glyphs, one distinct shape+colour per provider, so the five cards are
//     distinguishable at 24 px
//
// Output: src/core/icons.mjs (base64 PNG data URIs). Re-run after changing a colour.
//
//   node scripts/make-icons.mjs

import { deflateSync } from "node:zlib"
import { writeFileSync, mkdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const SIZE = 64

// ── minimal PNG encoder (8-bit RGBA, no interlace) ───────────────────────────
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const body = Buffer.concat([Buffer.from(type, "ascii"), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([len, body, crc])
}

/** @param {Buffer} rgba width*height*4 */
function encodePng(width, height, rgba) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // colour type: RGBA
  // raw scanlines, filter byte 0 per row
  const raw = Buffer.alloc((width * 4 + 1) * height)
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4)
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ])
}

// ── shapes (all in unit coordinates, 0..1) ───────────────────────────────────
const shapes = {
  circle: (x, y) => (x - 0.5) ** 2 + (y - 0.5) ** 2 <= 0.27 ** 2,
  diamond: (x, y) => Math.abs(x - 0.5) + Math.abs(y - 0.5) <= 0.33,
  triangle: (x, y) => {
    // apex up, base at y = 0.78
    if (y < 0.24 || y > 0.78) return false
    const t = (y - 0.24) / (0.78 - 0.24)
    const half = 0.06 + t * 0.28
    return Math.abs(x - 0.5) <= half
  },
  ring: (x, y) => {
    const d = Math.max(Math.abs(x - 0.5), Math.abs(y - 0.5))
    return d >= 0.19 && d <= 0.32
  },
  hexagon: (x, y) => {
    const dx = Math.abs(x - 0.5)
    const dy = Math.abs(y - 0.5)
    return dy <= 0.29 && dx + dy * 0.5 <= 0.31
  },
  bars: (x, y) => {
    // three stacked bars — "several providers in one package"
    for (const [y0, y1] of [[0.26, 0.36], [0.45, 0.55], [0.64, 0.74]]) {
      if (y >= y0 && y <= y1 && x >= 0.24 && x <= 0.76) return true
    }
    return false
  },
}

function hex(text) {
  const n = parseInt(text.replace("#", ""), 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

/**
 * Render one 64×64 icon: a rounded-square tile in `bg`, with `mark` in white.
 * 4×4 supersampling for the mark and the corner radius, so edges are not jagged.
 */
function render(bgHex, markName, { radius = 0.22, fg = "#ffffff" } = {}) {
  const [br, bg_, bb] = hex(bgHex)
  const [fr, fg_, fb] = hex(fg)
  const mark = shapes[markName]
  if (!mark) throw new Error(`unknown mark: ${markName}`)

  const out = Buffer.alloc(SIZE * SIZE * 4)
  const SS = 4
  for (let py = 0; py < SIZE; py++) {
    for (let px = 0; px < SIZE; px++) {
      let tileCov = 0
      let markCov = 0
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const x = (px + (sx + 0.5) / SS) / SIZE
          const y = (py + (sy + 0.5) / SS) / SIZE
          if (insideRounded(x, y, radius)) {
            tileCov++
            if (mark(x, y)) markCov++
          }
        }
      }
      const total = SS * SS
      if (!tileCov) continue
      const a = tileCov / total
      const m = markCov / total
      // mark composited over the tile
      const r = Math.round(br * (1 - m) + fr * m)
      const g = Math.round(bg_ * (1 - m) + fg_ * m)
      const b = Math.round(bb * (1 - m) + fb * m)
      const i = (py * SIZE + px) * 4
      out[i] = r
      out[i + 1] = g
      out[i + 2] = b
      out[i + 3] = Math.round(a * 255)
    }
  }
  return out
}

function insideRounded(x, y, r) {
  if (x < 0 || x > 1 || y < 0 || y > 1) return false
  const dx = Math.min(x, 1 - x)
  const dy = Math.min(y, 1 - y)
  if (dx >= r || dy >= r) return true
  return (r - dx) ** 2 + (r - dy) ** 2 <= r * r
}

function dataUri(rgba) {
  return `data:image/png;base64,${encodePng(SIZE, SIZE, rgba).toString("base64")}`
}

// ── icons ─────────────────────────────────────────────────────────────────────
// Provider icons are magpie's own bundled icon SVGs (yetone/magpie, MIT),
// rasterized to 64x64 transparent PNGs and embedded as data URIs (auth.icon must
// be a data:/https picture; a built-in icon name is only usable from the
// marketplace registry). Sources: docs/community-icons/*.svg + *.png.
// Only the plugin-level icon is still generated here.
const PROVIDER_PNGS = {
  ICON_MIMO: "mimocode.png",
  ICON_QODER: "qoder.png",
  ICON_TRAE: "trae.png",
  ICON_WORKBUDDY: "workbuddy-color.png",
  ICON_ZCODE: "zai.png",
}

const pluginIcon = dataUri(render("#1f2937", "bars", { radius: 0.28 }))
const pngUri = (file) => `data:image/png;base64,${readFileSync(join(root, "docs", "community-icons", file)).toString("base64")}`

// ── emit ─────────────────────────────────────────────────────────────────────
const lines = [
  "// Provider icons are magpie's own bundled icon SVGs (yetone/magpie, MIT),",
  "// rasterized to 64x64 transparent PNGs and embedded as data URIs. A plugin's",
  "// auth.icon must be a data:/https picture; a built-in icon name is only usable",
  "// from the marketplace registry, so the PNGs keep the same artwork while the",
  "// host accepts them. Sources: docs/community-icons/*.svg (+ .png renders).",
  "//   ICON_MIMO      ← mimocode.svg",
  "//   ICON_QODER     ← qoder.svg",
  "//   ICON_TRAE      ← trae.svg",
  "//   ICON_WORKBUDDY ← workbuddy-color.svg",
  "//   ICON_ZAI       ← zai.svg",
  "// The plugin-level icon stays our generated mark (package.json magpie.icon).",
  "// Icons are from yetone/magpie (MIT) via the magpie-community marketplace icon",
  "// names; see NOTICE.md.",
  "",
  "export const PLUGIN_ICON =",
  `  "${pluginIcon}"`,
  "",
  ...Object.entries(PROVIDER_PNGS).flatMap(([name, file]) => [`export const ${name} =`, `  "${pngUri(file)}"`, ""]),
]

const out = join(root, "src", "core", "icons.mjs")
mkdirSync(dirname(out), { recursive: true })
writeFileSync(out, lines.join("\n"), "utf8")

// Patch the plugin icon into package.json so nobody has to paste a 500-char base64
// string by hand (and so re-running this script is the only way it ever changes).
const pkgPath = join(root, "package.json")
const pkg = JSON.parse(readFileSync(pkgPath, "utf8"))
pkg.magpie ??= {}
pkg.magpie.icon = pluginIcon
writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8")

console.log(`✓ 写入 ${out}`)
console.log("  provider 图标内嵌 magpie 社区 PNG：", Object.values(PROVIDER_PNGS).join(", "))
