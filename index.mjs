// magpie provider plugin: the cpa-multi-plugins family.
//
// ⚠ This file is the *only* place the host looks for plugins: every named export
// ending in `Plugin` becomes one provider card. Assembly only — the hooks live in
// `src/providers/<provider>/`.
//
//   cpa-mimo      src/providers/mimo      MiMo（小米）      key 通道 + cookie 通道
//   cpa-qoder     src/providers/qoder     Qoder              CN + Intl，按账号分区域
//   cpa-trae      src/providers/trae      Trae               CN / SOLO / Intl 变体
//   cpa-workbuddy src/providers/workbuddy CodeBuddy          CN / Global / Intl 三 realm
//   cpa-zcode     src/providers/zcode     ZCode              Z.AI + BigModel
//
// Export names are hand-written one per provider on purpose: the host keys on the
// name, and a generated export is invisible to static analysis and to anyone
// counting "how many providers did this package really register".
//
// Each factory returns `async (input) => hooks` — exactly what the host awaits.
// Do not call them here *and* await: the export itself must be the function.

import { mimoPlugin } from "./src/providers/mimo/index.mjs"
import { qoderPlugin } from "./src/providers/qoder/index.mjs"
import { traePlugin } from "./src/providers/trae/index.mjs"
import { workbuddyPlugin } from "./src/providers/workbuddy/index.mjs"
import { zcodePlugin } from "./src/providers/zcode/index.mjs"

export const CpaMimoPlugin = mimoPlugin()
export const CpaQoderPlugin = qoderPlugin()
export const CpaTraePlugin = traePlugin()
export const CpaWorkbuddyPlugin = workbuddyPlugin()
export const CpaZcodePlugin = zcodePlugin()

/** Debug surface — plain data only (never a plugin object: it does not end in `Plugin`). */
export const _internal = {
  package: "@cpa/cpa-multi-plugins",
  providers: ["cpa-mimo", "cpa-qoder", "cpa-trae", "cpa-workbuddy", "cpa-zcode"],
}