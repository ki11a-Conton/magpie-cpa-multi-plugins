# workbuddy → magpie 移植台账

源：`upstream/cpa-multi-plugins/plugins/workbuddy`（Go，只读）
产物：`src/providers/workbuddy/**`，provider id `cpa-workbuddy`，显示名 `CPA CodeBuddy`
测试：`tests/workbuddy-plugin.test.mjs`、`tests/workbuddy-chat.test.mjs`、`tests/workbuddy-errors.test.mjs`（共 29 条，全部假 fetch，不出网）

---

## 一、逐文件对应

| 本目录 | 源文件（行号） | 移植了什么 | 没移植什么 |
|---|---|---|---|
| `context.mjs` | `main.go:78-106`、`billing.go:19-66`、`usage_config.go:434-453` | 三个 realm（cn / global / intl）的网关、Origin、X-Domain、billing 座位；`regionOf` / `regionFromDomain` / `platformOf` 的判定顺序 | 面板里的 `login_region` / `login_platform` 下拉框（magpie 用登录按钮表达，见下） |
| `headers.mjs` | `main.go:549-674`（commonHeaders / backendHeaders / applyPlatformHeaders / applyRealmHeaders）、`billing.go:168-193`、`models.go:698-722` | 四套头：登录 / 聊天 / 计费 / `/v3/config` 探测。含 Intl 头覆盖、IDE 血统头、`X-Conversation-*` 三兄弟 | 无 |
| `payload.mjs` | `payload.go:25-81`（`prepareUpstreamBody` 单 pass） | ①`stream:true` ②`tool_choice` 对象→字符串、`none` 删 tools ③`developer`→`system`、脏 tool_call / 孤儿 tool 结果剔除 ④system 里的被封杀模板串替换 + `reasoning_effort` 镜像 + hy3/hy4 思考等级 ⑤历史 reasoning 折进 `<thought>` ⑥Global/Intl 首条补 system ⑦`max_completion_tokens`→`max_tokens` | `payload.go:551-837` 里给测试/其它调用点留的单步函数（`normalizeToolsForUpstream` 等）——功能已含在单 pass 里 |
| `stream.mjs` | `stream.go:213-460`（pump / head gate）、`stream.go:782-821`（`workBuddyStreamFrame`）、`stream.go:589-747`（aggregate） | OpenAI SSE 规整、首帧守卫（错误在正文前 → 真状态码）、空流守卫、非流式聚合、tool_call delta 合并 | `streamHeadTimeout` 的时间预算（改成「读到第一段正文或错误」为止）、`astream` 异步推流到宿主的桥（magpie 的 loader 直接返回 Response） |
| `errors.mjs` | `chat_error.go:35-436`、`model_ratelimit.go:38-242` | 11102 / 11115 / 11128 / 413 / 裸 403(WAF) / 401 / 402 / 429 / 6004 / 5xx 的分级与文案；6004 的 `(uid, model)` 注册表（带声明式重置时刻、本地快速失败） | 宿主的按状态冷却（`statusError.StatusCode()`）——magpie 自己按状态码做 |
| `login.mjs` | `oauth.go:141-461` | state 轮询登录、账号端点重试（400/800ms）、uid 从 JWT claims 兜底、`accountId` 只放昵称不编造 | 登录态持久化到 `workbuddy.json`（宿主负责）、cookie jar（Node fetch 无共享 jar；state 本身足够） |
| `refresh.mjs` | `keepalive.go:72-101`（`refreshCall`） | `X-Refresh-Token` 头续期、`X-Auth-Refresh-Source: workbuddy`、合并语义回传 metadata、4xx/业务码 → `signIn: expired` | 22 小时定时保活（`keepaliveHours`）——宿主自己会在到期前调 `refresh` |
| `models.mjs` | `models.go:660-1047`（`/v3/config` 双身份探测 + nonChat 过滤 + 能力映射）、`models.go:1133-1241` | 双 UA（IDE / CLI）并集、`nonChatModel` 四条过滤、context/output/vision/reasoning 能力映射、快照降级 | enterprise 端点（`/console/enterprises/personal/models`）的**排序权威**那一路（见 §三） |
| `usage.mjs` | `billing.go:477-617`（`packageRemainUsed` + `fetchUserResource`） | 资源包三组口径的合并（周期优先 / 终身兜底）、`used = max(reported, size-remain)`、签到加包不算负消耗、金额换算成 magpie 的 amount+limit 窗口 | 多包逐条展示（只给主窗口 + 包数）、`/v2/billing/meter/checkin-activity-status` 的签到状态（T2 见 §三） |
| `util.mjs` | `oauth.go:432-461`、`redact.go` | JWT 取 uid、宽松数字/字符串、截断 | 无 |

---

## 二、T1 完成度

| 项 | 状态 | 说明 |
|---|---|---|
| `config` + 静态模型表 | ✅ | 6 条引导模型（`context.mjs`），对象形状、`modalities` 数组 + `tool_call`；未登录也有内容 |
| 登录 | ✅ | 三个按钮：CodeBuddy CN（CLI 平台）/ WorkBuddy CN（workbuddy 平台）/ CodeBuddy Intl（IDE 平台）。`authorize()` 只等一次**本地 bind**：auth/state 在后台发起，浏览器先打开本机落地页 `/start`，落地页再 302 到服务端发的 authUrl；轮询与取账号全在 `callback()` |
| 续期 | ✅ | `POST {base}/v2/plugin/auth/token/refresh`，凭证走 `X-Refresh-Token`，串行（`createRefreshLock`），合并语义 |
| 请求路径 | ✅ | `/chat/completions` → 上游 `/v2/chat/completions`：body 白名单改写 + 四套头 + 首帧守卫 + SSE/聚合双形态 |
| 错误分级 | ✅ | 11102→404（模型级）、6004→403（模型级 + 快速失败）、11115/11128/413/WAF→400（请求级）、401→401、402→402、5xx→本地重试后 503 + `X-Upstream-Status` |
| SSE 转换 | ✅ | 上游本身就是 OpenAI SSE；这里做的是**规整 + 守卫**（错误帧、空流、裸 JSON 行）与 tool_call 合并 |
| 模型目录 | ✅（单路） | `/v3/config` 实时拉 + 双身份并集 + 快照降级 + 静态兜底 |
| 额度 | ✅ | `get-user-resource` 资源包 → 一条带 `used` 的窗口（`amount` + `limit`），无容量时给 `error` + 空窗口 |

---

## 三、未移植清单（明确不做，或只做了一半）

| 源文件 / 功能 | 状态 | 为什么 |
|---|---|---|
| `models.go:441-660` enterprise 端点（`/console/enterprises/personal/models`） | ❌ 只做一半 | 它提供的是**排序权威 + cli agent 名单**，能力字段仍要被 `/v3/config` 覆盖。只走 `/v3/config` 拿到的 roster 已包含全部可选模型，少的是「官方客户端的排序」。补它的收益是顺序更像官方，风险是多一条会 500 的路径 |
| `checkin.go`、`credits_handler.go`（签到 / 领试用 / 兑换） | ❌ T2 未做 | 有端点但需要 `(uid, device)` 维度的去重与「今日是否已领」状态机；本轮优先把对话打通。`config` 里没声明 `checkin`，宿主不会显示签到按钮 |
| `taskcenter.go`、`task_auto.go`、`task_chat.go`、`task_events.go`、`school.go`、`growth.go`、`claim*.go` | ❌ T3 | 活动/任务/学院/裂变，宿主没有对应 UI，属于「面板与后台任务」那一类 |
| `panel.html`、`panel.go`、`management.go`、`host_bridge.go`、`lifecycle.go` | ❌ T3 | magpie 自己画面板与卡片 |
| `cooldown.go`、`scheduler.go`、`policy.go`、`proxy_policy.go`、`net_dial.go`、`keepalive.go` 的主体 | ❌ 宿主已做 | 多账号冷却/调度/拨号策略/保活定时器都由 magpie 承担；插件只保留单账号的「这个错误算谁的」 |
| `adopt.go`、`authfile.go`、`auth_persistence.go`、`models_persist.go`、`pending_persist.go` | ❌ 宿主已做 | 账号文件读写与迁移由 magpie 负责 |
| 模型别名（`oauth-model-alias` / `resolveUpstreamModel`） | ❌ 未做 | 宿主侧有别的机制；源的别名表来自 CPA 配置，magpie 没有等价输入 |
| `intlAliasDisplayNames` + `learnedRealModel`（Intl 别名友好名 / 学习真实模型） | ❌ 未做 | 纯展示润色 + 需要跨请求累计；不影响可用性 |

---

## 四、实测依据 / 验证 / 脆弱点

### 依据
- 协议事实：`docs/PROTOCOL.md` §codebuddy-cn、§codebuddy-intl、§workbuddy（端点/头/body/字段/6004 语义）
- 代码事实：`main.go:78-106,549-674`、`oauth.go:141-461`、`keepalive.go:72-101`、`payload.go:25-383,393-519,705-812`、`chat_error.go:35-436`、`model_ratelimit.go:38-242`、`models.go:660-1241`、`billing.go:140-617`
- 真实载荷样本：`*_test.go`（`models_v3_test.go` 的能力字段、`model_ratelimit_test.go` 的 6004 文案、`oauth_login_*_test.go` 的登录响应形状）

### 验证
```bash
node --test tests/workbuddy-plugin.test.mjs tests/workbuddy-chat.test.mjs tests/workbuddy-errors.test.mjs
node scripts/check.mjs
```
测试全程假 `fetch`：不联网、不写盘（额度缓存只在内存，测试里 `clearUsageCache()`）。

### 已知脆弱点（上游一收紧就会失效的地方）
1. **`/v3/config` 的 UA**：`CodeBuddyIDE/4.12.0`（IDE 身份）与 `CLI/2.63.2`（CLI 身份）是 2026-09 实测值；版本落后只会在 Global/Intl 少几个模型（缩减表），不会报错。
2. **`X-Conversation-*` 三兄弟**：Global/Intl 网关 2026-10 起要求它们存在，缺了回 11128。若上游改成校验**跨轮连续性**，随机 id 会失效。
3. **11128 模板串词表**（`payload.mjs` 的 `BLOCKED_PATTERNS`）：这是内容过滤的黑名单，上游改词表就得跟着改；命中与否只表现为 400/空流，不会在日志里明说。
4. **6004 文案里的重置时刻格式**（`将于 YYYY-MM-DD HH:MM:SS UTC+8 重置`）：正则只认这个形状；改了口径就只能退 1 分钟默认窗口。
5. **CN 登录的 `platform`**：默认 `CLI`（源里 `currentLoginPlatform()` 的默认），WorkBuddy 客户端谱系用 `workbuddy`。如果厂商收紧到只认 `workbuddy`，CN 第一个按钮会失败、第二个仍然可用。
6. **`X-Product: SaaS` / `X-IDE-Version` 等画像头**：任何一次官方客户端升级都可能改版本号；这些是「像不像官方客户端」的输入，退化表现通常是 401/11128 而不是明确报错。

---

## 2026-12 同步（workbuddy 0.9.68 / 官方 5.13.1）

- 版本串：官方桌面 5.13.1 / CLI 2.185.0；新增 X-Agent-Core、X-Agent-Runtime、X-Agent-Type、
  X-Tenant-Id/X-No-Tenant-Id；CN 的 message-id 变 32-hex，X-Request-ID 与 message-id 同值。
- `payload.mjs`：onlyReasoning 模型的 reasoning_effort 默认值（11 个 family）、reasoning_content
  回填、cache_retention 默认 long、历史 reasoning 折叠改 opt-in、11-18 累积脱敏三句、
  带横线 11-128 识别。
- 未移植：`fingerprint.go` 的 TLS ClientHello 指纹（Chrome_133，依赖 tls-client；零 npm 依赖
  约束下 Node 内置 fetch 无法复现）、`debug_dump.go`、CPA 面板/调度/账号池。


---

## 2026-12-18 社区额度同步（对照 magpie-community workbuddy 0.2.75）

- usage 主路径改用 `/billing/meter/get-user-resource-summary` + WorkBuddy meter 头；
- CreditGroups 拆 Credits / Extra credits / Total credits（前两条 aside）+ Prepaid；
- enterprise meter 与旧 `/v2` 明细作为降级；图标改 magpie 内置 `workbuddy-color`。


---

## 2026-12-18 提示词缓存：会话 id 必须稳定

- 实测：每次新 X-Conversation-ID → cache hit=0、credit 0.09；
  复用同一套 → hit=2304/2433、credit 0.01（贵 9 倍的差别）。
- `conversation.mjs`：入站 session 头 → 第一条 user 消息 → 按账号稳定；
  每账号 salt 落盘，重启后同一条对话 id 不变；同一次发送的多步共用 request id。
- `normalizeUsageFrame` 补上 `prompt_tokens_details.cached_tokens` /
  `cache_write_tokens`（含 `cache_miss_tokens`、`credit`），否则命中也不可见。
- 依据：magpie-community/plugins packages/workbuddy（会话 id 口径）。


---

## 2026-12-21 WorkBuddy 5.13.2 反风控同步

- 桌面端 5.13.2，CLI 仍 2.185.0；聊天头族不变，X-IDE-Version 5.13.2。
- 逆向 `resources\app.asar.unpacked\native\turing-sdk`：
  - `turing_sdk.node` 是 N-API 桥，加载同目录 `TuringShieldSDK.dll`。
  - `configure(109144, "WorkBuddy", "5.13.2")`；`fetchDeviceToken({usingCachedMessage:true,
    includesOutdatedMessage:true, includesDeviceInfo:true})` → `v3:...`（~1.2KB）。
  - 官方注入 `X-Device-Token` 到官方域名（product endpoint + trusted origins + signin）。
- 插件：`turing.mjs` 动态加载本机 SDK（零依赖），缓存/预热/2s 预算；realm 不匹配或
  SDK 不可用则省略；聊天/额度/签到/v3config 注入。
- 聊天仍保留 CLI 的 X-Agent-Core/Runtime/Type（VLM 路径 5.13.2 去了，但 CLI 没去）。


---

## 2026-12-31 WorkBuddy 5.14.2 同步

- 桌面端 5.14.2（build-id `5.14.2+git-37286fcc2f0`，`version` 37.10.3-47），CLI 2.185.0 → **2.191.1**。
- 逆向 5.14.2 的 `app.asar` + `app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs`：
  - `buildVlmGatewayHeaders` / `applyGatewayHeaders` / `applyTraceHeaders` 与 5.13.2 逐字一致（WorkBuddy/{app}×2 + CLI/{cli}）；
    VLM 网关路径依旧没有 X-Agent-Core/Runtime/Type。
  - `product.json`：`config.turingSdk.channelId=109144`、`config.qimei36AppKey={darwin:"0MAC070JLSCWV1CM", win32:"0WIN070JLSH64IEE"}`、endpoint `https://www.workbuddy.cn`。
  - CLI 2.191.1 新增头：
    - `X-Client-Version` / `X-Client-Platform` / `X-Client-Product`：`injectClientIdentityHeaders` 对第一方 URL 一律注入，
      值 = productVersion(5.14.2) / `toCliClientOsPlatform()`(windows|macos|linux) / applicationName(WorkBuddy)。
    - `X-Feature-Module`：`resolveFeatureModule`，传了 featureModule 用它；ideType 与 ideName 都是 `cli` 时 `cli_local`；
      否则 undefined，模型调用处写成空串。桌面给 CLI 的 CLIENT_INFO_IDE_TYPE=WorkBuddy → 空串。
    - `X-Channel-Type`：来自 telemetryClientInfo.channel，普通桌面聊天没有该字段，会被 `deleteHeaderCaseInsensitive` 删掉。
    - `X-Device-Id` / `X-Channel-Device-Id` / `X-Device-Name`：仅 `isDeviceReportPath`（/auth/state、/auth/sessions/report 等）+ `shouldAttachDeviceHeaders()` 时注入。
    - `X-Model-ID`：仅 search 路径。
    - `X-Agent-*` 四件套（Core=agent-cli / Intent=craft / Purpose=conversation / Runtime=other，Type 由 `resolveModelCallAgentType` 给 main）未变。
  - 设备风控：`applyDeviceRiskHeaders` → `DeviceRiskHeaderProvider`（Turing），`DEVICE_RISK_LOOKUP_TIMEOUT_MS=5000`，
    `buildDeviceRiskHeaders` token 优先、error 截 64 字符写 `X-Device-Token-Error`。
- Turing SDK 5.14.2：`TuringShieldSDK.dll` 2014760B、`turing_sdk.node` 162072B（5.13.2 是 1838120B / 151552B）。
  实测 node 加载：`configure(109144,"WorkBuddy","5.14.2")` → `fetchDeviceToken({usingCachedMessage:true,includesOutdatedMessage:true,includesDeviceInfo:true,timeoutMs:15000})` 122ms 返回 1242B `v3:...`。
- 插件（0.6.18）：`context.mjs` 版本常量 5.14.2 / 2.191.1；`chatHeaders` 补 `x-client-version` / `x-client-platform` /
  `x-client-product` / `x-feature-module:""`；`turing.mjs` 自动发现最新版本目录，无需改动。
- 校验：全量 441/441/0（新增 1 条「5.14.2 CLI 新头」断言）。


---

## 2026-12-31 二次对齐：5.14.2 设备风控（0.6.19）

- 事故：0.6.18 第一发真机请求（17:55:29）200 之后，17:55:36 同账号 **134\*\*\*\*5070** 被 APISIX 网关回 `401 Authorization Required` HTML；
  17:56:00 refresh 回 `12153 invalid_grant: refresh token revoked`，账号被服务端登出（JWT exp=2027-01-14，不是过期）。
  同一秒另一账号 14750479684 用**同一套 0.6.18 头**拿到 200。
- 依据 5.14.2 `cli/dist/turing-device-token-worker.js`（未压缩源码）与 bundle 内 `TuringDeviceTokenService` /
  `DeviceRiskHeaderProvider` / `buildDeviceRiskHeaders` 重写 `turing.mjs`：
  - 刷新间隔 4min → **5min**；失败退避：固定 30s → **30s·2^(n−1)、封顶 5min**，成功清零。
  - `fetchDeviceToken` `timeoutMs` 15000 → **35000**；`configure` 第 4 参 `keychainStorageEnabled=false`。
  - 有界等待 2000 → **5000ms**，且**只给进程内第一次请求**（`firstWaitApplied`），随后只读快照；快照已有 token/error 不等。
  - 失败不再静默：SDK 抛错/不可用 → `x-device-token-error: -100005`；空结果 → `-100004`；`WorkBuddyTuringSdk` 域整数码原样；
    token 优先于 error；error 只留可打印 ASCII 截 64 字符（与官方 `buildDeviceRiskHeaders` 同形）。
  - `_internals.raw()/snapshot()/refresh()` 供测试与排查；未改任何聊天/计费/签到头。
- 测试：`workbuddy-turing` 3 → 8 条（失败形态、可信域码、token 优先、退避计数、header 清洗、默认禁用）；全量 **446/446/0**。
- 真机：0.6.19 只做 SDK 冒烟（magpie-bun 内首调 105ms 拿到 1298B `v3:` token、二次 0ms 命中缓存），
  **没有**再向 workbuddy 发聊天请求；134\*\*\*\*5070 需重新登录。


---

## 2026-12-31 深逆：Turing token 绑进程身份 → 改用 WorkBuddy-app.exe worker（0.6.20）

- **Frida 17.32.1 插桩**（spawn node.exe，probe 加载 5.14.2 `turing_sdk.node` 真取 token，hook kernel32）看到 SDK 取 token 时调用：
  `GetModuleFileNameW/A(NULL)` → `E:\node\node.exe`；`GetModuleFileNameW(hmod)` → `…\turing_sdk.node`；
  `GetCommandLineA/W` 多次；`CreateToolhelp32Snapshot(0x4,0)`、`EnumProcessModules`、`IsDebuggerPresent`、`GetCurrentProcess`。
- **同一份 SDK，换宿主 exe，token 长度就变**：node.exe 1286/1290、magpie-bun.exe 1298、WorkBuddy-app.exe（`ELECTRON_RUN_AS_NODE=1` 跑探针）**1362**。
- **Frida 只伪造 `GetModuleFileNameW(NULL)`**（hmod==NULL 且 buffer 够大时写 `…\versions\5.14.2\WorkBuddy-app.exe` 并改返回值）→ node 的 token **1290 → 1362**，与真 WorkBuddy-app.exe 相同。
  ⇒ Turing token 的载荷绑定进程镜像路径（与 Marvis `GetModuleFileNameA` 判据同源）。
- **官方桌面端怎么算 token**（`~/.workbuddy/logs/main.log`、`daemon.log`）：
  `scope=turing-sdk` 的 `[TuringSdk] device token ready {"reason":"startup","prefix":"v3:","length":1314,"durationMs":162}`，并每 5 分钟 `background device token refresh ready`；
  daemon 侧 `[ParentRPC] rpc slow {"channel":"desktopHost:getTuringDeviceToken"…}` → **WorkBuddy-app.exe 主进程**算、CLI 经 RPC 取。
- **官方 CLI 的 worker 管线**（bundle 里 `buildTuringWorkerLaunch` / `runTuringDeviceTokenWorkerProcess` / `createTuringWorkerProxyBinding`）：
  `command=process.execPath`（= WorkBuddy-app.exe），`args=[…execArgv, <resources>\app.asar.unpacked\cli\dist\turing-device-token-worker.js]`，
  env `ELECTRON_RUN_AS_NODE=1` + `CODEBUDDY_TURING_WORKER=1` + `CODEBUDDY_TURING_WORKER_CONFIG={addonPath,channelId,productName,productVersion,keychainStorageEnabled,requestTimeoutMs:35000,budgetMs:125000}`；
  stdio pipe（**stdin 保持打开**——关掉会触发 worker 的 `parentGone` 立刻 exit 0，stdout 什么都读不到），stdout 逐行找 `__TURING_RESULT__{ok,token|code}`，
  budget=max(125000, timeout+30000)，超时杀进程回 `-1001`，无结果 `-100005`。
- **插件 0.6.20**（`turing.mjs`）：新增 `workerOf()`（定位 `WorkBuddy-app.exe` / `turing-device-token-worker.js` / `build\Release\turing_sdk.node`）与
  `runDeviceTokenWorker()`；`fetchFromSdk()` 优先走 worker（成功 `{token}`，失败 `{code}` 照旧走 `x-device-token-error`），找不到 exe/worker 才回退同进程 SDK。
  实测：magpie-bun 内 `withTuringDeviceToken` 首调 **341ms 拿到 1362B `v3:` token**（此前同进程 SDK 为 1298B）。
- 校验：`workbuddy-turing` 8 → 9 条（新增 `parseWorkerResult` 协议解析），全量 **447/447/0**。
- 未解决：官方主进程 token 长度约 1306–1314（Electron 主进程环境），ELECTRON_RUN_AS_NODE worker token 1362（环境/命令行/模块列表不同）；
  服务端是否要求"主进程那一份"未知。下一步候选：直接走 `desktopHost:getTuringDeviceToken` RPC 或 CDP 取官方 token 对照。


---

## 2026-12-31 0.6.20 真机小流量验证（18:28–18:38）

- 经 magpie 网关对 `cpa-workbuddy/deepseek-v4.1-flash` 发 4 发（3 非流式 + 1 流式，均极短 prompt），全部落到**未受 0.6.18 污染**的 `18419467646`：
  18:28:50 / 18:29:58 / 18:31:11 / 18:34:55 → **200**（1.2–1.5s，正常内容与 usage），无 401、无 12153、无 sign-in alert，expires 保持 2027-01-14。
  对比 0.6.18：17:55:29 首发 200 → 17:55:36 第二发 401 → 17:56:00 12153 revoked。
- 被 0.6.18 打过的两个号确认已死，且**重新登录也会被很快踢**（疑似账号级标记）：
  - `134****5070`：17:55:29 首发后 401，refresh revoked。
  - `14750479684`（uid 5709bfc0）：17:55:36 换号请求后也被吊销（18:22:38 的 12153）。18:31:23 重新登录出现新条目 `cpa-workbuddy#0u0lby`／`147****9684`，
    18:33:53 首发 **200** → 18:34:55 **401** → 18:35:05 **12153 revoked** → 18:35:37 lapsed；18:36:37 再次重新登录、18:37:36 又 200。
  - 结论：这两个号不要再拿去验证；重新登录状态不持久。
- 官方主进程 token 对照未做成：从本 shell 直起 `WorkBuddy-app.exe` 秒退；走外层 `WorkBuddy.exe` 被 launcher 记 `nonzero-death` / `forwarded` 并弹过「WorkBuddy 修复」（已关闭，未改其安装）。
- 结论：0.6.20（WorkBuddy-app.exe 官方 worker token）在未污染账号上连续 4 发 200 未触发吊销，明显优于 0.6.18；仍建议小流量、分账号观察。


---

## 2026-12-31 0.6.21：worker 环境洗白 + 加载即预取

- 实验：最小环境变量集（35 键：SYSTEMROOT/PATH/TEMP/APPDATA/LOCALAPPDATA/ProgramFiles/ComSpec/PATHEXT/… + 代理）下 `WorkBuddy-app.exe` worker 仍 181–202ms 出 1362B token（两次都 ok）。
- `turing.mjs`：`runDeviceTokenWorker` 的 env 由 `{...process.env, …}` 改为 `workerEnv(config)` 白名单（`WORKER_ENV_KEEP` + `ELECTRON_RUN_AS_NODE=1` + `CODEBUDDY_TURING_WORKER=1` + `CODEBUDDY_TURING_WORKER_CONFIG`），不再把 `CPA_*`/`DSH_*`/magpie 私有变量带进 Electron（SDK 导入表有 `GetEnvironmentStringsW`，环境也是指纹面）。
- `workbuddyPlugin()` 构造时即 `prefetchTuringDeviceToken()`（magpie 加载插件 ≈ 官方 desktop 的 `post-ready.prefetch-turing-device-token`）：首个请求前 token 已就绪，之后按 5 分钟后台刷新。
- magpie-bun 实测：洗白 env 后首调 207ms 拿到 1366B token（env 变了长度 1362→1366，环境确实影响 payload）。
- 校验：`workbuddy-turing` 9 → 10 条（新增 workerEnv 洗白断言），全量 **448/448/0**。


---

## 2026-12-31 0.6.22：官方实测抓包 ground truth → 对齐 /v3/config 头族与 CN 探测 UA

- 方法：自写 Python MITM（`cryptography` 现场签 CA + 按主机叶子证书，监听 127.0.0.1:8787）；清掉 `ELECTRON_RUN_AS_NODE` 后
  `WorkBuddy.exe --proxy-server=http://127.0.0.1:8787 --ignore-certificate-errors` 启动，子进程 `HTTPS_PROXY` + `NODE_TLS_REJECT_UNAUTHORIZED=0`。
  （踩坑：`ELECTRON_RUN_AS_NODE=1` 残留会让 WorkBuddy 每次从 shell 起都秒退，launcher 记 `nonzero-death`；清掉即 `beacon-ok`。）
- 抓到 `GET https://www.workbuddy.cn/v3/config`（UA `WorkBuddy/5.14.2 WorkBuddy/5.14.2 CLI/2.191.1`）完整头：
  Accept / Authorization(len 1637) / X-Product: SaaS / X-Requested-With: XMLHttpRequest / User-Agent /
  X-Request-ID(32 hex) / X-User-Id / X-Domain: www.workbuddy.cn / **X-Device-Token: v3:…（len 1362）** /
  X-Client-Version: 5.14.2 / X-Client-Platform: windows / X-Client-Product: WorkBuddy / X-IDE-Version: 5.14.2 / **X-Product-Version: 5.14.2**。
  **无** X-Codebuddy-Request、无 X-IDE-Type/Name。`POST /v2/report` 同款头族（也带 X-Device-Token 1362）。
  ⇒ 官方抓包里的 X-Device-Token 长度 1362 与我们的 worker token 完全一致（主进程日志 18:51/18:53 startup 也是 1362）。
- 对照发现插件旧 `v3ConfigHeaders` 缺 `x-client-version/platform/product`、`x-ide-version`、`x-product-version`、`x-request-id`，还多发了官方没有的 `x-codebuddy-request`；
  CN 目录探测用的还是老 UA `CodeBuddyIDE/4.12.0 CodeBuddy/4.12.0`。
- 修复（0.6.22）：`v3ConfigHeaders(auth, ua)` 加 `ua === OFFICIAL_CHAT_UA` 官方分支（按抓包原样，`x-request-id` CN 用 `officialMessageID()` 32 hex）；
  `probesFor("cn")` → `[OFFICIAL_CHAT_UA, V3_CONFIG_UA]`；legacy `V3_CONFIG_UA` / `V3_CONFIG_CLI_UA` 分支保留。
- 测试：`workbuddy-audit` 新增「CN 目录探测优先官方 UA」断言（x-client-*、x-ide-version、x-product-version、x-request-id、无 x-codebuddy-request），全量 **449/449/0**。
- 未抓到 `/chat/completions`：CUA 请求 WorkBuddy 窗口授权超时（APP_ACCESS_TIMED_OUT），没驱动官方 UI 发消息；聊天头仍以 CLI 2.191.1 静态逆向为准。
- 收尾：MITM 代理已停、临时目录已删；WorkBuddy 已按正常环境重新拉起（beacon-ok）。

---

## 2026-12-31 0.6.23：行为层节流（同账号串行 + 最小间隔）

- 背景：zai 家已有 `concurrency.mjs` 的每号 1 并发闸门，WorkBuddy 没有——同一个号可以被连续猛打（多步工具调用/重试叠上来）。
- 新增 `src/providers/workbuddy/throttle.mjs`：
  - `acquireAccountSlot(uid, signal)`：按 uid 的 FIFO 队列 + `minGapMs`（默认 **1200ms**）最小开始间隔；前一个没 release 就一直等；`signal` abort 会立即退出队列。
  - `holdResponse(resp, release)`：把上游 `Response.body` 包一层 ReadableStream，**读到 done / 被 cancel / 出错才 release**（流式响应全生命周期占着槽）；无 body 的响应立即 release。
  - 兜底：`maxHoldMs` 默认 10 分钟，超时强制放行（防 body 没人消费卡死）；`CPA_WORKBUDDY_THROTTLE=0` 关闭；`CPA_WORKBUDDY_MIN_GAP_MS` 调间隔；`NODE_TEST_CONTEXT` 下默认关（测试用 `_internals.setPolicy({enabled:true})` 打开）。
- `loader.mjs`：rate-limit（6004 本地注册表）检查之后 `await acquireAccountSlot(uid, init?.signal)`；拿到 `Response` 后 `handedOff=true; return holdResponse(response, releaseOnce)`，异常路径 `finally` 里 release；节流关闭时 `acquireAccountSlot` 返回 `null`，直接返回原 Response 不包流。
- 测试：新增 `tests/workbuddy-throttle.test.mjs` 5 条（串行+间隔、跨账号不阻塞、holdResponse 读完/cancel/无 body、loader 集成「第一发流没读完第二发打不到上游」、默认策略），全量 **454/454/0**（`--test-timeout=90000`；用 60s 会把 zai 那条「默认等 60s」测试误伤成超时）。

---

## 2027-01-01 0.6.24：学社区版 + magpie-workbuddy-turing 修「掉登录态」

参考：
- `magpie-community/plugins` → `packages/workbuddy` 0.2.104（#2156/#3100）：*a chat's 401 that names no reason spends no refresh token*；0.2.100（#3143）：*a bare 401 needn't spend the refresh token*。README「401 处置」整段。
- `wscffaa/magpie-workbuddy-turing`（0.2.92-turing.6）：Turing Shield `X-Device-Token` 跨平台实现 + `README.md` §「12 月 25 日腾讯图灵盾风控变动分析」「401/12153 处置与恢复核验」+ `scripts/configure-magpie.mjs` 防掉线调参 + 提交 `a6a805ce`「隔离账号续期状态」。

学到的关键结论（都落到了代码里）：
1. **一个没有 `invalid_token`（WWW-Authenticate）也没有 WorkBuddy 数字业务码的 401，不是登录失效的凭据**。社区版实测：WorkBuddy 的前门（APISIX）对「它不收的 token」才回 `401 + WWW-Authenticate: Bearer realm="copilot", error="invalid_token"`；也有路径对**有效**登录回裸 401。对裸 401 去 refresh，一次失败的 refresh 可能把整个登录 12153 revoke。→ 裸 401 → `X-Magpie-Sign-In: kept`，account 保持，不花 refresh token。
   - 我们 17:55:36 被踢那次，收到的正是 **APISIX `401 Authorization Required` HTML**（无 invalid_token、无 code）；旧代码把它当 `sign_in_expired` → magpie 标号 → `auth.refresh` → 12153 revoked。这条路径与社区版修复前一致。
2. **续期失败只认 `invalid_grant`，或 `revoked` 且 12153/401**；只出现 12153（通用刷新失败码）不算撤销。其它（5xx/429/网络）是暂时故障，保留账号稍后重试。
3. **续期/登录也要 `X-Device-Token`**（图灵盾）。该仓库：`/v2/plugin/auth/state`、`/v2/plugin/auth/token`、续期、额度、`/v3/config`、语音、聊天共 5 处钩子都要带；我们之前只在 checkin/usage/models/chat 带，**refresh/login 没带**。已补 `withTuringDeviceToken` 到 `refresh.mjs` 与 `login.mjs` 的 state/token/account。
4. **CN 个人号拿不到设备令牌时 fail-closed**（该仓库默认行为：`503 turing_token_unavailable`、保留登录；`MAGPIE_WORKBUDDY_FAIL_OPEN=1` 才放行）。我们旧逻辑是拿不到也照发（可能 401 → 标号 → refresh 没带 token → 12153）。已加 `turingEnforced(auth)` + loader 503 + refresh 普通 Error；`CPA_WORKBUDDY_TURING_FAIL_OPEN=1` 放行。
5. **进程/客户端竞争**：同一账号不要同时在官方桌面端和 magpie 登（两边抢一次性 refresh token，掉得更快）；magpie 里也不要有第二个 workbuddy 插件同时登录同号（本机 `@magpie-community/opencode-workbuddy-auth` 的 `workbuddy` 目前 not signed in，OK）。magpie 侧建议 `maxRPM 4-5`、`maxSessions 2`、`trayUsageEvery ≥ 30`；掉线后别批量秒重登（可能 401→11140）。
6. 该仓库还做了账号级状态隔离（`a6a805ce`）：续期结果按账号核对、保存后读回；锁忙且登录过期时 503 等待，不标死。我们的 `refresh-lock` 是进程内 in-flight + 60s 回放，跨进程不隔离——记录为后续可改进项。

改动：
- `errors.mjs` 401 分支三分（裸 401 kept / invalid_token 或带码 → sign_in_expired）。
- `refresh.mjs` `refreshGone()` 判定 + 设备令牌 + 无令牌不发；`login.mjs` 三处请求带令牌；`turing.mjs` 新增 `turingEnforced(auth)`。
- 测试：errors +3（裸 401 kept、invalid_token 真失效、12153 非撤销不 expired）、turing +1（CN 无令牌 → 503 kept 且不发上游），全量 **458/458/0**。

### 0.6.25：修正 0.6.24 的 fail-closed 过严（无令牌源自动 fail-open）

- 反馈：朋友机器上用 0.6.24 报 `HTTP 503 turing_token_unavailable`（WorkBuddy CN 需要 X-Device-Token…本地拿不到设备令牌）。
- 原因：0.6.24 `turingEnforced(auth)` 只看 `realmAllows`，**不管本机有没有令牌源** → 没装 WorkBuddy 桌面端 / 版本里没有 `native/turing-sdk` / Linux 等不支持的平台，所有 CN 请求都被 503 拦死。
- 修：`turingEnforced` 先 `ensureSdk()`，返回 null（找不到安装 / SDK 加载失败）→ 返回 false → **不拦，退回 0.6.23 的照发行为**（headers 里 `X-Device-Token-Error: -100005` 和官方 SDK 失败时同形）；只有 SDK 在、但这次取不到令牌才 503。新增 `turingStatus()`（sdk 有无 / sdkDir / worker / productVersion / error）并在 503 文案里带上版本与错误码。`CPA_WORKBUDDY_TURING_FAIL_OPEN=1` 仍可强制放行。
- 验证（magpie-bun）：正常环境 `turingEnforced(cn)=true`（严格）；把 `LOCALAPPDATA` 指向空目录模拟没装 WorkBuddy → `false`、`turingStatus().sdk=false`。全量 **458/458/0**。
- 给朋友的即时绕行：设 `CPA_WORKBUDDY_TURING_FAIL_OPEN=1`（用户环境变量，重启 magpie）或升级 0.6.25；根治：装官方 WorkBuddy 桌面端（要含 `native/turing-sdk`）。

### 0.6.26：修 0.6.25 的 fail-open 反噬（无令牌照发 → 401 → 掉登录态）

- 反馈：朋友机器**装了 WorkBuddy**，0.6.24 报 503（拿不到令牌），升级 0.6.25 后「发一次对话直接掉登录态」。
- 推测路径（与代码相符）：他的机器上我们的 SDK 探测没命中（路径/版本布局不同）→ 0.6.25 自动 fail-open → 请求不带 `X-Device-Token` 发出 → WorkBuddy CN 回 401（带 `invalid_token`）→ 我们的 401 当「真登录失效」→ 账号标掉线 / 继而 refresh。
- 修（0.6.26）：
  1. 恢复 fail-closed 默认：CN 无令牌 → 503 `turing_token_unavailable` + `kept`，**不发上游**。
  2. `turingTokenMissing = !hasDeviceToken && turingExpected(auth)` 传入 `responseForUpstream`：**无令牌发出的请求收到 401（即使 `invalid_token`）→ 401 + `X-Magpie-Sign-In: kept` + code `turing_required_401`**，绝不标账号失效；`frameResponse` 的 401 路径同样带。
  3. 续期：`turingTokenMissing` 时 `refreshGone` 也不判 `signInExpired`（普通 Error，账号保留）。
  4. 探测加强：`readFlatVersion` 增加 `Resources/version`、`resources/build-id.txt`、`Resources/build-id.txt`；`turingStatus().searched` + 503 文案列出查过的路径；`CPA_WORKBUDDY_DIR` 可指自定义安装目录。
  5. `turingExpected` 忽略 `CPA_WORKBUDDY_TURING_FAIL_OPEN`，这样即使手动 fail-open 也保留 401/续期保护（测试环境下 disabled → 保护不启用，不影响旧断言）。
- 测试 +1（fail-open 无令牌发出收到 invalid_token 401 → kept），全量 **459/459/0**。
- 待朋友提供：系统（Win/macOS）、WorkBuddy 版本、安装路径，或 0.6.26 的 503 新文案（会列出 `查过：…` 的路径）→ 定位探测为何没命中。

### 0.6.27：探测放宽 + diag 脚本

- 0.6.26 反馈：朋友 Win 上装了 WorkBuddy 仍 503。加强 `installRoots()`：对 `%LOCALAPPDATA%\Programs`、`%LOCALAPPDATA%`、`%ProgramFiles%`、`%ProgramFiles(x86)%`、`%ProgramW6432%` 列目录，把名字里含 `workbuddy`/`codebuddy`（不分大小写）的目录都加为候选；macOS 扫 `/Applications`、`~/Applications` 的 `*.app/Contents`；Linux 扫 `~/.local/share`、`/opt`、`XDG_DATA_HOME`。候选仍要求 `resources|Resources/app.asar.unpacked/native/turing-sdk/index.cjs` 存在。
- 新增 `scripts/diag-workbuddy.mjs`：输出 platform/runtime/env、`turingStatus()`（sdk/sdkDir/worker/productVersion/error）与 `turingSearchPaths()` 是否存在。
- 测试仍 459/459/0。
