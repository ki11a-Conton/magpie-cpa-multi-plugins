// Qoder 供应商的装配 —— 只有装配，实现在同目录各文件里。
//
// 契约：docs/PORT-CONTRACT.md §二/§三/§六。provider id 与显示名是**对外契约**，
// 不许改（改了等于换一个 provider：登录态与用量历史的主键就变了）。
//
//   ① config          context.mjs staticModels()   静态模型表（未登录也有内容）
//   ② auth.methods    login.mjs                    设备码 ×2（国内/国际）+ PAT ×2
//   ③ auth.refresh    refresh.mjs                  按 token 前缀分流，一次性 refresh 串行
//   ④ auth.loader     loader.mjs                   COSY 签名 + body 编码 + SSE 解包 + 错误分流
//   ⑤ auth.usage      usage.mjs                    积分池 + 套餐名
//   ⑥ provider.models models.mjs                   实时目录 → 快照 → 静态表

import { definePlugin } from "../../core/plugin.mjs"
import { ICON_QODER } from "../../core/icons.mjs"
import { PROVIDER, PROVIDER_NAME, REFRESH_LEAD_MS, REGION_CN, SDK, siteOf, staticModels } from "./context.mjs"
import { methods } from "./login.mjs"
import { refreshHook } from "./refresh.mjs"
import { loaderHook } from "./loader.mjs"
import { usageHook } from "./usage.mjs"
import { providerModels } from "./models.mjs"

/**
 * Qoder 供应商。
 *
 * ⚠ 形态：`definePlugin(spec)` 的返回值**就是**契约要的那个
 * `async (input) => hooks`。所以这里只把它 `return` 出去，**不许**在内部再调用
 * 一次 —— 多调一层得到的是 Promise，`typeof` 不是 function，宿主会把整个导出
 * 当成「不是插件」而静默跳过。
 *
 * @returns {(input: any) => Promise<any>}
 */
export function qoderPlugin() {
  return definePlugin({
    id: PROVIDER,
    name: PROVIDER_NAME,
    npm: SDK,
    icon: ICON_QODER,
    // config 的 api 是静态的，选 CN 网关作代表；真实请求由 loader 按账号区域
    // 返回各自的 baseURL（Qoder 是「一个上游两个区域」，见 context.mjs）。
    api: `${siteOf(REGION_CN).gateway}/algo/api/v2/service/pro/sse`,
    // 上游按积分扣、且 COSY 会话是每账号一份，并发 2 足够且不会互相抢配额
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