// MiMo 供应商 —— 装配文件。
//
// 移植自 `upstream/cpa-multi-plugins/plugins/mimo`（MIT）：
//   context.mjs   站点/区域/模型表/两条通道的头部
//   oauth.mjs     官方 CLI 的 X25519 浏览器授权（loopback 回调 + AES-GCM 解密）
//   exchange.mjs  serviceLogin → STS：把桌面登录态换成可用的 serviceToken
//   login.mjs     登录方式（OAuth / 粘贴 sk / 粘贴 cookie）+ 续期
//   loader.mjs    请求路径：模型改写、通道头、会话重铸、错误分级、SSE 清洗
//   usage.mjs     /user/usage 额度窗口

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
