import { definePlugin } from "../../core/plugin.mjs"
import { ICON_ZCODE } from "../../core/icons.mjs"
import { OPENAI_BASE, PROVIDER, PROVIDER_NAME, PROVIDER_ZAI, REFRESH_LEAD_MS, SDK, staticModels } from "./context.mjs"
import { methods } from "./login.mjs"
import { refreshHook } from "./refresh.mjs"
import { loaderHook } from "./loader.mjs"
import { usageHook } from "./usage.mjs"
import { providerModels } from "./models.mjs"
import { checkinHook } from "./checkin.mjs"

export function zcodePlugin() {
  return definePlugin({
    id: PROVIDER,
    name: PROVIDER_NAME,
    npm: SDK,
    icon: ICON_ZCODE,

    api: OPENAI_BASE[PROVIDER_ZAI],

    maxConcurrency: 2,
    refreshLead: REFRESH_LEAD_MS,
    staticModels,
    methods,
    refresh: refreshHook(),
    loader: loaderHook(),
    usage: usageHook(),
    models: providerModels,

    checkin: checkinHook(),
  })
}