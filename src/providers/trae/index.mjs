import { definePlugin } from "../../core/plugin.mjs"

import { API_BASE, ICON, PROVIDER, PROVIDER_NAME, REFRESH_LEAD_MS, staticModels } from "./context.mjs"
import { loaderHook } from "./loader.mjs"
import { methods } from "./login.mjs"
import { modelsHook } from "./models.mjs"
import { refreshHook } from "./refresh.mjs"
import { usageHook } from "./usage.mjs"
import { checkinHook } from "./checkin.mjs"

// 设置开关（供应商编辑器 → 插件选项）：
//   agent_v5 默认开 —— CN/SOLO 聊天走 Trae 的 v5 通道（/api/agent/v5/generate，加密体）；
//   关闭后走旧的 /api/agent/v3/llm_utils_chat 通道（2026-12-26 起多数账号被 4011 拒）。
// 键名与官方 magpie Trae 插件的 v5 开关同名。
const CHANNEL_OPTIONS = [
  {
    key: "agent_v5",
    label: "Chat through the v5 channel",
    description:
      "CN/SOLO chat goes to Trae's v5 channel (/api/agent/v5/generate, sealed body). Off: it goes to the older llm_utils_chat channel instead, which has returned 4011 for most accounts since 2026-12-26.",
    default: true,
    labels: { zh: "走 v5 通道", "zh-TW": "走 v5 通道" },
    descriptions: {
      zh: "CN/SOLO 聊天走 Trae 的 v5 通道（/api/agent/v5/generate，密封体）。关闭后改走旧的 llm_utils_chat 通道——2026-12-26 起多数账号会收到 4011。",
      "zh-TW": "CN/SOLO 聊天走 Trae 的 v5 通道（/api/agent/v5/generate，密封體）。關閉後改走舊的 llm_utils_chat 通道——2026-12-26 起多數帳號會收到 4011。",
    },
  },
]

export function traePlugin() {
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
    options: CHANNEL_OPTIONS,

    checkin: checkinHook(),
  })
}
