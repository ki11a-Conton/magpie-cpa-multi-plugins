import { definePlugin } from "../../core/plugin.mjs"
import { ICON_QODER } from "../../core/icons.mjs"
import { PROVIDER, PROVIDER_NAME, REFRESH_LEAD_MS, REGION_CN, SDK, siteOf, staticModels } from "./context.mjs"
import { methods } from "./login.mjs"
import { refreshHook } from "./refresh.mjs"
import { loaderHook } from "./loader.mjs"
import { usageHook } from "./usage.mjs"
import { providerModels } from "./models.mjs"

export function qoderPlugin() {
  return definePlugin({
    id: PROVIDER,
    name: PROVIDER_NAME,
    npm: SDK,
    icon: ICON_QODER,

    api: `${siteOf(REGION_CN).gateway}/algo/api/v2/service/pro/sse`,

    maxConcurrency: 2,
    refreshLead: REFRESH_LEAD_MS,
    staticModels,
    methods,
    refresh: refreshHook(),
    loader: loaderHook(),
    usage: usageHook(),
    models: providerModels,
  })
}