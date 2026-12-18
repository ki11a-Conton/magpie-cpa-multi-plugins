// ZCode（智谱 GLM 编码套餐）供应商的装配。
//
// 契约：docs/PORT-CONTRACT.md §二/§三/§六。
//
//   ① config          context.mjs staticModels()   固定目录（上游无模型端点）
//   ② auth.methods    login.mjs                    CLI OAuth ×2（Z.AI / BigModel）
//   ③ auth.refresh    refresh.mjs                  plan JWT 无 exp → 显式「不续期」
//   ④ auth.loader     loader.mjs                   OpenAI 兼容直通 + 身份头 + V4 签名
//   ⑤ auth.usage      usage.mjs                    billing/balance 额度包
//   ⑥ provider.models models.mjs                   按套餐收窄的固定目录
//   ⑦ auth.checkin    checkin.mjs                  免费额度领取（活动 + 3007 自动过码）

import { definePlugin } from "../../core/plugin.mjs"
import { ICON_ZCODE } from "../../core/icons.mjs"
import { OPENAI_BASE, PROVIDER, PROVIDER_NAME, PROVIDER_ZAI, REFRESH_LEAD_MS, SDK, staticModels } from "./context.mjs"
import { methods } from "./login.mjs"
import { refreshHook } from "./refresh.mjs"
import { loaderHook } from "./loader.mjs"
import { usageHook } from "./usage.mjs"
import { providerModels } from "./models.mjs"
import { checkinHook } from "./checkin.mjs"

/**
 * ZCode 供应商。
 *
 * ⚠ 形态：`definePlugin(spec)` 的返回值**就是** `async (input) => hooks`，
 * 只能 return，不能再调用一层（否则导出变成 Promise，宿主当成非插件静默跳过）。
 *
 * @returns {(input: any) => Promise<any>}
 */
export function zcodePlugin() {
  return definePlugin({
    id: PROVIDER,
    name: PROVIDER_NAME,
    npm: SDK,
    icon: ICON_ZCODE,
    // config 的 api 静态取国际网关作代表；真实 base 由 loader 按账号上游返回
    api: OPENAI_BASE[PROVIDER_ZAI],
    // coding-plan 网关对并发比较宽松，但积分按次扣 —— 2 足够，多了只会抢配额
    maxConcurrency: 2,
    refreshLead: REFRESH_LEAD_MS,
    staticModels,
    methods,
    refresh: refreshHook(),
    loader: loaderHook(),
    usage: usageHook(),
    models: providerModels,
    // 免费额度领取（活动/周末/Start Plan）：每天自动 + 卡片上的「签到」按钮。
    // 命中验证码活动时会在本机 Edge 弹一个窗口自动过码（captcha.mjs）。
    checkin: checkinHook(),
  })
}