import { definePlugin } from "../../core/plugin.mjs"
import { ICON_MIMO } from "../../core/icons.mjs"
import { DEFAULT_KEY_BASE, NPM, PROVIDER, PROVIDER_NAME, staticModels } from "./context.mjs"
import { methods, refresh } from "./login.mjs"
import { loader } from "./loader.mjs"
import { usageHook } from "./usage.mjs"

const REFRESH_LEAD = 5 * 60_000

export function mimoPlugin() {
  return definePlugin({
    id: PROVIDER,
    name: PROVIDER_NAME,
    npm: NPM,
    api: DEFAULT_KEY_BASE,
    icon: ICON_MIMO,
    maxConcurrency: 4,
    refreshLead: REFRESH_LEAD,
    staticModels,
    methods,
    refresh,
    loader,
    usage: usageHook(),
  })
}
