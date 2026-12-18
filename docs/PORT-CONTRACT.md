# 移植契约 —— cpa-multi-plugins → magpie 插件

这份文件是**执行者唯一规范**。动手前读一遍；写代码时按节查，不要通读别的文档。

- 源（只读）：`upstream/cpa-multi-plugins/plugins/{mimo,qoder,trae,workbuddy,zcode}` —— Go 写的 CPA 插件
- 参考实现（只读）：`D:\Download games\magpie\dist\magpie-marvis-free` —— 高质量 magpie 插件范本
- 已发布先例（只读）：`%USERPROFILE%\.config\magpie\plugins\node_modules\@magpie-community\opencode-qoder-auth\index.mjs`
  —— 它自己就是 CPA qoder 的移植（头注释写明 ported from CLIProxyAPI），形态可参照
- 产物：当前工作区 = 一个 npm 包 `magpie-cpa-multi-plugins`，五个具名导出 = 五个 magpie 供应商

---

## 一、为什么能移植：两边的边界不一样

CPA 插件要自己干：账号存储、OAuth、管理 API、面板 UI、签到活动、模型目录、额度、请求改写、
流式转发、重试、冷却、跨账号调度、host 桥。

magpie **宿主自己干**掉一半：账号落盘、轮询/故障转移/重试/并发、登录 UI、额度卡片、路由排序。
插件只需要**单账号适配层**。所以移植面 =

| 必须 | 说明 |
|---|---|
| `config` | 声明 provider + 静态模型表（未登录也要有内容） |
| `provider.models` | 该账号能看到的模型 |
| `auth.methods` | 登录（OAuth / 设备码 / PAT 粘贴 / Cookie 粘贴 / 本机客户端导入） |
| `auth.refresh` | 续期（合并语义） |
| `auth.loader` | 单请求改写：鉴权头、签名、body 形状、SSE 转换、错误分流 |
| `auth.usage` | 额度窗口 |

| 丢掉（magpie 已做，别重写） | 丢掉的源文件 |
|---|---|
| 多账号池、调度、并发、重试策略 | `pool/`、`scheduler/`、`*_retry.go`、`cooldown.go` 的主体 |
| 账号文件读写、adopt 迁移 | `authfile.go`、`adopt.go`、`preserved_persist.go` |
| 面板 HTTP 服务与后台任务 | `panel.go`、`management.go`、`host_bridge.go`、`taskcenter.go`、`campaign.go` |
| 签到/领奖/错峰票务 | `checkin.go`、`claim*.go`、`offpeak*.go`（**除非**便宜且稳，见 §六 T2） |

---

## 二、五个供应商（id 与显示名已定，不许改）

| 导出名 | provider id | 显示名 | 源目录 | 上游 |
|---|---|---|---|---|
| `CpaMimoPlugin` | `cpa-mimo` | `CPA MiMo 小米` | `plugins/mimo` | 小米 MiMo |
| `CpaQoderPlugin` | `cpa-qoder` | `CPA Qoder` | `plugins/qoder` | qoder.com / qoder.cn（单供应商、按账号分区域） |
| `CpaTraePlugin` | `cpa-trae` | `CPA Trae` | `plugins/trae` | trae.cn / SOLO / marscode（按账号分 variant） |
| `CpaWorkbuddyPlugin` | `cpa-workbuddy` | `CPA CodeBuddy` | `plugins/workbuddy` | copilot.tencent.com / workbuddy.ai / codebuddy.ai |
| `CpaZcodePlugin` | `cpa-zcode` | `CPA ZCode` | `plugins/zcode` | api.z.ai / open.bigmodel.cn |

**为什么带 `cpa-` 前缀**：社区已经有 `@magpie-community/opencode-qoder-auth`（id `qoder` / `qoder-cn`）
等同类插件。provider id 是登录态与用量历史的主键，撞 id 会让两边互相覆盖。加前缀 = 可与社区插件共存。

导出名必须以 `Plugin` 结尾 —— magpie 把**每一个具名导出**当成一个独立插件（`_internal` 例外）。

---

## 三、文件布局（写作用域）

```
index.mjs                      # 只装配：五个具名导出 + _internal（Lead 写）
package.json                   # Lead 写
src/core/                      # 共享内核（Lead 写，其他人只读）
src/providers/mimo/            # Lead
src/providers/qoder/           # 队友 A
src/providers/zcode/           # 队友 A
src/providers/trae/            # 队友 B
src/providers/workbuddy/       # 队友 B
tests/<provider>-*.test.mjs    # 谁的 provider 谁写
docs/                          # Lead 写
upstream/                      # 只读，任何人不得改动
```

单个 provider 目录建议形态（按需增删）：

```
context.mjs     站点常量：hosts / 区域 / client_id / 默认模型表 / SDK / BASE
models.mjs      实时模型目录（含快照降级）
login.mjs       登录：authorize + callback（OAuth / 设备码 / 粘贴 / 本机导入）
refresh.mjs     续期（串行、合并语义）
loader.mjs      请求路径：鉴权头 / 签名 / body 编解码 / SSE → OpenAI / 错误分流
usage.mjs       额度窗口（一律经 src/core/quota.mjs 构造）
protocol.mjs    （可选）签名、设备身份、常量表
index.mjs       组装：export function qoderPlugin() { return definePlugin({...}) }
PORT.md         移植台账：已移植 / 未移植 / 依据的 Go 文件与行号
```

**不许碰别人的目录**。core 缺东西 → 先在自己的 provider 目录里实现，然后在回报里说明，
不要改 `src/core/**`、`index.mjs`、`package.json`、`tests/` 根下别人的文件。

---

## 四、共享内核 API（`src/core/*`，已实现，照用）

```js
// src/core/plugin.mjs
export function definePlugin(spec) -> async (input) => ({ config, auth, provider })

// spec:
// {
//   id, name, npm = "@ai-sdk/openai-compatible", api,
//   icon?, maxConcurrency?, refreshLead?,
//   staticModels: () => Record<id, modelCfg>,     // 未登录时的目录，必须有内容
//   methods: () => Method[],                      // 登录方式
//   refresh?: (auth, provider) => Promise<authPatch | undefined>,
//   loader: (getAuth, provider) => Promise<{ baseURL, apiKey, headers?, fetch } | {}>,
//   usage?: (getAuth, provider) => Promise<{ plan?, windows: [], error? }>,
//   checkin?: (getAuth, provider) => Promise<{ outcome, credit?, streak?, message? }>,
//   models?: (provider, { auth }) => Promise<Record<id, modelEntry>>,
// }

// src/core/config.mjs
export function mergeModels(defaults, user)   // 用户改过的字段优先，只补缺

// src/core/http.mjs
export async function req(url, { method = "GET", headers, body, timeoutMs = 30000, signal })
  // -> { status, ok, headers, text, json, response }   不因 HTTP 状态抛错
export async function reqJson(url, opts)      // 非 2xx 抛 HttpStatusError（带 .status/.text）
export function sleep(ms, signal)
export function qs(obj)                        // URLSearchParams 字符串
export function joinUrl(base, path)

// src/core/errors.mjs
export function jsonResponse(body, status = 200, headers)
export function modelError(status, code, message)         // 模型级：403 / 404
export function signInExpired(message)                    // -> Error{ signIn: "expired" }
export function upstreamError(status, code, message, headers)  // 上游 5xx → 503 吸收
export function headerSafe(value)                          // latin-1 安全（中文/全角括号必须过它）
export function classifyStatus(status, text)               // -> { modelLevel, signIn, retriable, busy }
export function parseSignInHeader(h)                       // X-Magpie-Sign-In: kept / renewed

// src/core/sse.mjs
export function passThrough(response, extraHeaders)        // 不改 body，只加头
export function openAISSEFromFrames(frames)                // AsyncIterable<string> -> Response(SSE)
export function singleShotToSSE(json, { model })           // 非流 JSON -> SSE Response
export function ensureStreamUsage(body)                    // 确保 stream_options.include_usage
export function normalizeUsage(usage)                      // -> { prompt_tokens, completion_tokens, total_tokens }
export function parseSSE(text)                             // 一次性解析（非流场景用）

// src/core/store.mjs
export function cacheDir(...parts)            // ~/.cache/magpie/<...>
export function readJson(file, fallback)
export function writeJsonAtomic(file, value)
export function accountFile(ns, provider, accountId, kind)  // 文件名带账号，禁止模块级 per-account 状态

// src/core/quota.mjs
export function usage({ plan, windows, error? })    // 五类写错直接抛
export function usageWindow(fields)                  // { name, used, limit, amount, unit, resetsAt, runsOutAt, aside, textOnly, display }
export function toIso(value)                         // 厂商时间 → ISO，解析不了就抛

// src/core/models.mjs
export function modelEntry(fields)      // OpenCode Model 形状（toolcall 无下划线、capabilities.input.image 必须是布尔）
export function snapshotPath(provider)
export function readSnapshot(provider)
export function writeSnapshot(provider, models)

// src/core/refresh-lock.mjs
export function createRefreshLock()     // { run(key, fn), clear(key), sweep() } 同 key 串行、成功回放 60s

// src/core/account-name.mjs
export function resolveAccount({ name, phone, urn })   // -> { accountId, uid }
export function maskPhone(p)
```

core 里没有的，自己 provider 内实现。**core 一旦发现缺口，回报给 Lead，不要自己改**。

---

## 五、钩子的硬性规矩（违反不报错，只静默出错）

1. **`config.models` 必须有内容** —— 未登录时它是唯一来源，空 = 「装上但 0 models」。
   模型表是**对象**（键=槽位名），不是数组。用户改过的值优先，只补缺不重置。
2. **`authorize()` 必须立刻返回** —— 等用户/等网络一律挪进 `callback()`。在 authorize 里 await 会和宿主死锁。
3. **`refresh` 是合并语义** —— 只返回新字段会覆盖掉旧的（access/refresh/expires 要一起给）。
4. **一次性 refresh_token 必须串行** —— 用 `createRefreshLock()`，键 = 账号身份，不是模块级变量。
5. **`loader.fetch` 不许读流** —— 把 `Response` 原样交回去。读了流 = 「只有第一段就结束」。
   要改 body 就换 body，并且去掉 `content-length` / `content-encoding`。
6. **错误分级**（弄错会打死整个账号）：
   - 模型不存在 / 该模型不可用 → **403 / 404**，只搁置这个模型
   - 真登录失效 → **401** 或 `throw signInExpired()`，只标记这个账号
   - 上游 5xx → 本地吸收重试，仍失败给 **503**（可重试），原始码放 `X-Upstream-Status` 头
   - 不要给裸 500/502：宿主 failover 不认 5xx，看到就整条路由死
7. **额度窗口**：`used` 必填（它同时是路由排序输入）；`aside` 窗口不参与路由；
   时间是 ISO（`toIso()`）；一条路由可读的窗口都没有 → `usage()` 抛。
8. **账号名**：`accountId` 是给人看的名字（手机号打码、昵称、邮箱），内部 ID 只进 `uid`。
   拿不到名字就空串，**不许编**。
9. **per-account 状态不许放模块级变量** —— 宿主在同一进程里跑所有账号。
   落盘文件名必须带账号。
10. **非 ASCII 不许直接进响应头** —— 过 `headerSafe()`（HTTP 头是 latin-1）。
11. **模型条目走两套形状**：`config` 静态表用 `modalities` + `tool_call`；
    `provider.models` 返回用 `capabilities.input` + `toolcall`。写混 = 能力静默为假。
    text-only 必须显式 `image: false`，省掉 ≠ 关掉。

---

## 六、交付分级（每个 provider 都要在 `PORT.md` 里写清自己在哪级）

**T1 必做 —— 能登录、能对话**

- `config` + 静态模型表（照抄源里的模型常量表）
- 至少一条能真正走通的登录方式（源里有什么给什么）
- `refresh`（能续就续；不续就明说为什么不续，别假装）
- `loader`：鉴权头 + 源里那套协议改写（body 编解码、SSE 转换、签名）+ 错误分流
- `usage`：源里有额度端点的给窗口；没有就 `{ error: "上游没有额度接口", windows: [] }`
- `provider.models`：源里有目录端点的实时拉 + 快照降级；只有静态表就静态

**T2 该做 —— 便宜且稳**

- `checkin`（源里有签到端点且无验证码）
- 模型目录快照、`rate` / `rateWas` / `free` 字段

**T3 不做（写进 `PORT.md`，别偷偷做）**

- 面板 HTML、管理 API、活动领取、错峰票务、captcha、跨账号调度
- 拆分历史 id（`trae-cn` / `qoder-cn` …）—— 我们只发布统一 id

---

## 七、验证方式

```bash
node --test                             # 全部测试（**无参**：目录参数在 Node 24 上会 MODULE_NOT_FOUND）
node scripts/check.mjs                  # 形状门（导出/钩子/config 模型/loader 形状/authorize 不阻塞）
node scripts/verify.mjs                 # 五个插件 × 五个 provider × registry-entry 一致性
node -e "import('./index.mjs').then(m=>console.log(Object.keys(m)))"
```

**测试不许出网**：用本地假 `fetch`（`globalThis.fetch = fakeFetch`）验证请求形状与错误分流。
真机联调只在本机已登录的账号上手动跑，不要在测试里跑。

每个 provider 至少三条测试：

1. 未登录时 `config` 声明了 provider 且 `models` 非空
2. `loader` 返回 `{ baseURL, apiKey, fetch }`，且 `fetch` 对上游错误按 §五.6 分流
3. `authorize()` 不 await（同步返回对象），`callback` 才出网

---

## 八、源码地图（按 provider 查，别通读）

| provider | 协议事实 | 请求路径 | 登录 | 额度 | 模型目录 |
|---|---|---|---|---|---|
| mimo | `docs/PROTOCOL.md` §mimo 无专章 → 看源码 | `executor.go` `stream.go` `exchange.go` | `oauth.go` `cookie_paste.go` `adopt.go` | `usage.go` | `models.go` |
| qoder | `docs/PROTOCOL.md` §qoder-intl / §qoder-cn | `stream.go` `body.go` `sign.go` `encoding.go` `machine_identity.go` | `oauth.go` `authfile.go` | `usage.go` `billing.go` `credits_handler.go` | `models.go` `models_groups.go` |
| trae | `docs/PROTOCOL.md` §trae-intl / §trae-cn / §trae-solo-cn | `upstream/client.go` `upstream/payload.go` `upstream/solosse.go` `intlupstream/client.go` `variant.go` | `auth/auth.go` `oauth_callback.go` `oauth_fallback.go` `intl_oauth_fallback.go` `device_identity.go` | `upstream/models.go`（额度相关）`intl_pay.go` | `upstream/models.go` `models_groups.go` |
| workbuddy | `docs/PROTOCOL.md` §codebuddy-cn / §workbuddy | `stream.go` `payload.go` `models.go`（含非 chat 过滤）`tag_scrub.go` `finish_reason.go` `net_dial.go` | `oauth.go` | `billing.go` `usage.go` `credits_handler.go` | `models.go`（`/v3/config` 双路） |
| zcode | `docs/PROTOCOL.md` §zcode（M1–M3） | `stream.go` `anthropic.go` `anthropic_sse.go` `signing.go` `system_prompt.go` `identity.go` | `oauth.go` `auth_keyres.go` `captcha_pool.go`（验证码部分 T3） | `quota.go` `plane.go` `usage.go` `preview.go` | `models.go` |

`docs/PROTOCOL.md` 是源仓库的**协议事实清单**（端点、头、body、字段、状态机），先读它再看代码，
比从 Go 里推快得多。各 provider 的 `*_test.go` 里有大量真实载荷样本，需要样例时去那里抠。

---

## 九、一句话验收

> 用户装上这个包，能在 magpie 里看到五个供应商；点登录能真的登进去；选中模型能真的流式对话；
> 额度卡片有数；模型级错误只死一个模型，登录级错误只死一个账号。