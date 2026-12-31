import { definePlugin } from "../../core/plugin.mjs"

import { API_BASE, ICON, PROVIDER, PROVIDER_NAME, REFRESH_LEAD_MS, staticModels } from "./context.mjs"
import { loaderHook } from "./loader.mjs"
import { methods } from "./login.mjs"
import { modelsHook } from "./models.mjs"
import { refreshHook } from "./refresh.mjs"
import { usageHook } from "./usage.mjs"
import { checkinHook } from "./checkin.mjs"
import { prefetchTuringDeviceToken } from "./turing.mjs"

export function workbuddyPlugin() {
  prefetchTuringDeviceToken()
  return definePlugin({
    id: PROVIDER,
    name: PROVIDER_NAME,
    api: API_BASE,
    icon: ICON,

    maxConcurrency: 2,
    refreshLead: REFRESH_LEAD_MS,

    staticModels,
    methods,
    refresh: refreshHook(),
    loader: loaderHook(),
    usage: usageHook(),
    models: modelsHook(),

    checkin: checkinHook(),
  })
}