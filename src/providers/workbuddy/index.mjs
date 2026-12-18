// Tencent CodeBuddy / WorkBuddy 的 magpie 供应商插件（provider id `cpa-workbuddy`）。
//
// 这个文件只做装配。改哪块看哪个文件：
//
//   context.mjs  三个 realm 的网关/常量 + 静态引导模型表
//   headers.mjs  登录头 / 聊天头 / 计费头 / 目录探测头（每套都是上游画像校验的输入）
//   payload.mjs  OpenAI body → `/v2/chat/completions` body（单 pass 改写）
//   stream.mjs   上游 SSE → OpenAI SSE（含「先看再说」的首帧守卫）与聚合
//   errors.mjs   错误分级（11102/11115/11128/6004/WAF/401/402/429/5xx）
//   login.mjs    登录（state 轮询，三种 realm/平台按钮）
//   refresh.mjs  续期（X-Refresh-Token 头，合并语义，串行）
//   models.mjs   目录（`/v3/config` 双身份并集 + 快照降级）
//   usage.mjs    额度（get-user-resource 资源包聚合）
//
// 源：upstream/cpa-multi-plugins/plugins/workbuddy（Go，只读）。
// 台账与未移植项见同目录 PORT.md。

import { definePlugin } from "../../core/plugin.mjs"

import { API_BASE, ICON, PROVIDER, PROVIDER_NAME, REFRESH_LEAD_MS, staticModels } from "./context.mjs"
import { loaderHook } from "./loader.mjs"
import { methods } from "./login.mjs"
import { modelsHook } from "./models.mjs"
import { refreshHook } from "./refresh.mjs"
import { usageHook } from "./usage.mjs"
import { checkinHook } from "./checkin.mjs"

/**
 * 装配出口：返回 `definePlugin(...)` 的产物，也就是宿主直接要的
 * `async (input) => ({ config, auth, provider })`。
 * 根 `index.mjs` 里 `export const CpaWorkbuddyPlugin = workbuddyPlugin()` 即完成挂接。
 */
export function workbuddyPlugin() {
  return definePlugin({
    id: PROVIDER,
    name: PROVIDER_NAME,
    api: API_BASE,
    icon: ICON,
    // 上游对单账号有频率限制，且 6004 是模型级限流 —— 并发 2 足够，多了只是互相抢
    maxConcurrency: 2,
    refreshLead: REFRESH_LEAD_MS,

    staticModels,
    methods,
    refresh: refreshHook(),
    loader: loaderHook(),
    usage: usageHook(),
    models: modelsHook(),
    // 每日签到（CN）：每天自动 + 卡片上的「签到」按钮。global 不支持（走专家加油包）。
    checkin: checkinHook(),
  })
}