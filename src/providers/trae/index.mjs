// Trae（CN / SOLO CN / Intl）的 magpie 供应商插件（provider id `cpa-trae`）。
//
// 这个文件只做装配：
//
//   context.mjs  三条谱系的常量 / client_id / 静态模型表 / 命名空间后缀
//   headers.mjs  IDE SOLO 头 / 积分头 / Intl Web 头 / OAuth 头
//   payload.mjs  OpenAI body → llm_utils_chat body（白名单）
//   solosse.mjs  SOLO SSE → OpenAI SSE（含首帧守卫）与聚合
//   intl.mjs     Intl Web SOLO remote（chat_sessions + events）
//   errors.mjs   错误分级（1005/4008 套餐、4001 模型不可用、401、413、5xx）
//   login.mjs    登录（本地回环 /authorize + PKCE + ExchangeToken + GetUserInfo）
//   refresh.mjs  续期（ExchangeToken 的 refresh 分支，合并语义，串行）
//   models.mjs   目录（CN get_detail_param / Intl GET models + 快照降级）
//   usage.mjs    额度（积分池 + 快请求次数）
//
// 源：upstream/cpa-multi-plugins/plugins/trae（Go，只读）。台账见 PORT.md。

import { definePlugin } from "../../core/plugin.mjs"

import { API_BASE, ICON, PROVIDER, PROVIDER_NAME, REFRESH_LEAD_MS, staticModels } from "./context.mjs"
import { loaderHook } from "./loader.mjs"
import { methods } from "./login.mjs"
import { modelsHook } from "./models.mjs"
import { refreshHook } from "./refresh.mjs"
import { usageHook } from "./usage.mjs"
import { checkinHook } from "./checkin.mjs"

/**
 * 装配出口：返回 `definePlugin(...)` 的产物 = 宿主直接要的 `async (input) => hooks`。
 * 根 `index.mjs` 里 `export const CpaTraePlugin = traePlugin()` 即完成挂接。
 */
export function traePlugin() {
  return definePlugin({
    id: PROVIDER,
    name: PROVIDER_NAME,
    api: API_BASE,
    icon: ICON,
    // 上游对同一账号的 chats 有频率风控（11128 类），并发 2 足够
    maxConcurrency: 2,
    refreshLead: REFRESH_LEAD_MS,

    staticModels,
    methods,
    refresh: refreshHook(),
    loader: loaderHook(),
    usage: usageHook(),
    models: modelsHook(),
    // 每日签到（CN / SOLO）：每天自动 + 卡片上的「签到」按钮。Intl 无此活动（inactive）。
    checkin: checkinHook(),
  })
}