import { mimoPlugin } from "./src/providers/mimo/index.mjs"
import { qoderPlugin } from "./src/providers/qoder/index.mjs"
import { traePlugin } from "./src/providers/trae/index.mjs"
import { workbuddyPlugin } from "./src/providers/workbuddy/index.mjs"
import { zcodePlugin } from "./src/providers/zcode/index.mjs"

const factories = {
  CpaMimoPlugin: mimoPlugin(),
  CpaQoderPlugin: qoderPlugin(),
  CpaTraePlugin: traePlugin(),
  CpaWorkbuddyPlugin: workbuddyPlugin(),
  CpaZcodePlugin: zcodePlugin(),
}

export function CpaMimoPlugin(input) {
  return factories.CpaMimoPlugin(input)
}

export function CpaQoderPlugin(input) {
  return factories.CpaQoderPlugin(input)
}

export function CpaTraePlugin(input) {
  return factories.CpaTraePlugin(input)
}

export function CpaWorkbuddyPlugin(input) {
  return factories.CpaWorkbuddyPlugin(input)
}

export function CpaZcodePlugin(input) {
  return factories.CpaZcodePlugin(input)
}

export const _internal = {
  package: "@cpa/cpa-multi-plugins",
  providers: ["cpa-mimo", "cpa-qoder", "cpa-trae", "cpa-workbuddy", "cpa-zcode"],
}
