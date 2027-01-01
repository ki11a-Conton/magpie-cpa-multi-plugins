# Release v0.6.27

**WorkBuddy 安装探测放宽 + 诊断脚本**（2027-01-01）

- 朋友反馈：电脑上装了 WorkBuddy，但 0.6.26 仍报 `503 turing_token_unavailable`。此前只认固定的几个根目录（`%LOCALAPPDATA%\Programs\WorkBuddy`、`%LOCALAPPDATA%\WorkBuddy`、`%ProgramFiles%\WorkBuddy`、`%ProgramFiles(x86)%\WorkBuddy`）。
- `installRoots()` 现在会**扫描同级目录**里任何含 `workbuddy`/`codebuddy` 的文件夹：`%LOCALAPPDATA%\Programs`、`%LOCALAPPDATA%`、`%ProgramFiles%`、`%ProgramFiles(x86)%`、`%ProgramW6432%`；macOS 扫 `/Applications`、`~/Applications` 下 `*.app/Contents`；Linux 扫 `~/.local/share`、`/opt`、`XDG_DATA_HOME`。
- 新增 `scripts/diag-workbuddy.mjs`：打印 platform/runtime/相关环境变量、`turingStatus()`（sdk/sdkDir/worker/productVersion/error）和 `turingSearchPaths()` 每个路径是否存在 —— 让朋友跑一下即可定位。
- 测试 459/459/0。

---

# Release v0.6.26

**回退 0.6.25 的 fail-open + 无令牌场景的 401/续期保护 + SDK 探测诊断**（2027-01-01）

- 朋友实测：机器**装了 WorkBuddy**，0.6.24 报 503，0.6.25 发一次对话就掉登录态。原因：0.6.25 无令牌也照发 → 上游 401（带 invalid_token）→ 被当登录失效。
- `turingEnforced` 恢复按 realm：CN 无令牌 → 503 `turing_token_unavailable` + `kept`、**不发上游**。
- 新增 `turingExpected(auth)` 与 `turingTokenMissing`：**没带设备令牌的请求收到 401（即使 `invalid_token`）→ `X-Magpie-Sign-In: kept`、code `turing_required_401`**，不判账号失效；续期在无令牌时不因 `refreshGone` 标 `signInExpired`。
- SDK 探测加强：`readFlatVersion` 多读 `Resources/version`、`resources/build-id.txt`、`Resources/build-id.txt`；`turingStatus().searched` + 503 文案列出「查过哪些路径」；`CPA_WORKBUDDY_DIR` 可指定安装目录。
- 测试 +1（fail-open 无令牌 401 → kept），全量 **459/459/0**。

---

# Release v0.6.25

**修复：没有本地 Turing 令牌源时不再 503 拦死（自动 fail-open）**（2027-01-01）

- 0.6.24 的 fail-closed 过严：机器没装 WorkBuddy 桌面端 / 版本里没有 `native/turing-sdk` / 不支持的平台 → 所有 CN 聊天请求被 `503 turing_token_unavailable` 拦死。
- `turingEnforced(auth)` 现在先看 `ensureSdk()`：**找不到任何令牌源 → 返回 false，不拦**，退回 0.6.23 的照发行为（headers 带 `X-Device-Token-Error: -100005`，与官方 SDK 失败同形）；只有「SDK 在，但这次取不到令牌」才 503。
- 新增 `turingStatus()`，503 文案带上本地 SDK 版本与取令牌错误码，便于排查；`CPA_WORKBUDDY_TURING_FAIL_OPEN=1` 仍可强制放行。
- 验证：normal env `turingEnforced(cn)=true`；模拟无 WorkBuddy（LOCALAPPDATA 指向空目录）→ `false`。测试 458/458/0。

---

# Release v0.6.24

**WorkBuddy 防掉登录态：学社区版 0.2.104 + `wscffaa/magpie-workbuddy-turing`**（2027-01-01）

- **裸 401 不标登录失效**（社区版 0.2.100/0.2.104）：401 若 `WWW-Authenticate` 没有 `invalid_token`、body 也没有 WorkBuddy 数字业务码（APISIX HTML 401、空体、无 code JSON），返回 401 + `X-Magpie-Sign-In: kept`，error code `upstream_bare_401`，**不触发 refresh、不标账号**；只有 `invalid_token` 或带业务码的 401 才是 `sign_in_expired`。
- **续期失败分类**（`refreshGone`）：仅 `invalid_grant` 或（`revoked` 且 code 12153 / HTTP 401）算登录失效；单独的 12153、5xx、429、网络错都按暂时失败保留账号。
- **续期与登录也带 `X-Device-Token`**：`refresh.mjs`、`login.mjs`（state/token/account）之前没带，现补齐（`wscffaa` 的 5 处钩子：OAuth+续期、额度/签到、`/v3/config`、语音、聊天）。
- **CN 拿不到设备令牌 fail-closed**：聊天 503 `turing_token_unavailable` + `X-Magpie-Sign-In: kept`，**不发上游**；续期抛普通错误、保留账号；`CPA_WORKBUDDY_TURING_FAIL_OPEN=1` 可退回旧行为（`turingEnforced(auth)`）。
- 文档补充「不要官方桌面端和 magpie 同时登同一号（抢刷一次性 refresh token）」「magpie 侧建议 maxRPM 4–5 / maxSessions 2 / trayUsageEvery ≥ 30min」。
- 测试 +4，全量 **458 / 458 / 0**。

---

# Release v0.6.23

**WorkBuddy 行为层节流：同账号 FIFO 串行 + 最小间隔 1200ms**（2026-12-31）

- 新增 `throttle.mjs`：按 uid 的 FIFO 槽 + `minGapMs`（默认 1200ms，`CPA_WORKBUDDY_MIN_GAP_MS` 可调）；同一账号同时只放一个上游请求，流式响应要等 body 读到结束 / cancel 才放下一发（`holdResponse` 包 ReadableStream），`maxHoldMs` 10 分钟兜底；`CPA_WORKBUDDY_THROTTLE=0` 关闭；不同 uid 互不阻塞。
- `loader.mjs` 聊天路径接入：rate-limit 检查后 `acquireAccountSlot`，拿 Response 后 `holdResponse` 挂 release，异常 `finally` 释放；节流关闭时零包装直通。
- 新增 `tests/workbuddy-throttle.test.mjs` 5 条；全量 **454 / 454 / 0**。

---

# Release v0.6.22

**实测抓包 ground truth：对齐官方 5.14.2 `/v3/config` 头族与 CN 目录探测 UA**（2026-12-31）

- 自写 MITM（`--proxy-server` + `--ignore-certificate-errors` 启动官方桌面端）抓到 `GET https://www.workbuddy.cn/v3/config` 与 `POST /v2/report` 完整头：**X-Device-Token len 1362**（与我们的 worker token 一致）、`X-Client-Version/Platform/Product`、`X-IDE-Version:5.14.2`、`X-Product-Version:5.14.2`、`X-Request-ID`；**没有** `X-Codebuddy-Request`。
- `v3ConfigHeaders` 加 `OFFICIAL_CHAT_UA` 官方分支（按抓包原样，含 `x-product-version` / `x-request-id`，去掉 `x-codebuddy-request`）；CN 目录探测 UA 改为 `[OFFICIAL_CHAT_UA, V3_CONFIG_UA]`。
- `workbuddy-audit` 新增断言；全量 **449 / 449 / 0**。未抓到 `/chat/completions`（CUA 授权超时，未驱动官方 UI）。

---

# Release v0.6.21

**WorkBuddy worker 环境洗白 + 加载即预取 token**（2026-12-31）

- `turing.mjs`：`runDeviceTokenWorker` 的 env 改为白名单 `workerEnv(config)`（系统必需项 + 代理 + `ELECTRON_RUN_AS_NODE=1`/`CODEBUDDY_TURING_WORKER=1`/`CODEBUDDY_TURING_WORKER_CONFIG`），不再把 `CPA_*`/`DSH_*` 等宿主私有变量带进 Electron（SDK 会读 `GetEnvironmentStringsW`）。最小 env 下 worker 仍 181–202ms 出 token。
- `workbuddyPlugin()` 构造时即 `prefetchTuringDeviceToken()`（对齐官方 desktop 的 `post-ready.prefetch-turing-device-token`）：插件加载就预热，首个请求前 token 就绪；之后 5 分钟后台刷新。
- magpie-bun 实测洗白 env 后首调 207ms 拿到 1366B `v3:` token；`workbuddy-turing` 9 → 10 条，全量 **448 / 448 / 0**。未发任何聊天请求。

---

# Release v0.6.20

**WorkBuddy Turing token 改由 WorkBuddy-app.exe 官方 worker 生成**（2026-12-31）

Frida 插桩实测：TuringShieldSDK 取 token 时读进程身份（`GetModuleFileNameW(NULL)` / `GetCommandLineW` / `CreateToolhelp32Snapshot` / `EnumProcessModules` / `IsDebuggerPresent`）；同一份 SDK 换宿主 exe，token 长度就变（node.exe 1290 / magpie-bun 1298 / WorkBuddy-app.exe 1362）；只把 node 的 `GetModuleFileNameW(NULL)` 伪造成 WorkBuddy-app.exe 路径，token 立刻 1290→1362。

- `turing.mjs` 新增 `workerOf()` + `runDeviceTokenWorker()`：优先起 **`WorkBuddy-app.exe`（`ELECTRON_RUN_AS_NODE=1`）+ 官方 `cli\dist\turing-device-token-worker.js`**，env `CODEBUDDY_TURING_WORKER=1` + `CODEBUDDY_TURING_WORKER_CONFIG={addonPath,channelId,productName,productVersion,keychainStorageEnabled,requestTimeoutMs:35000,budgetMs:125000}`，stdout 读 `__TURING_RESULT__{ok,token|code}`，budget 125s / 超时 `-1001`，与官方 CLI 的 worker 客户端同协议。
- 失败码照旧：`-100004` / `-100005` / `-1001` / 可信域整数码 → `x-device-token-error`；token 优先于 error；找不到 exe/worker 时回退同进程 SDK。
- `parseWorkerResult` 导出供测试；`workbuddy-turing` 8 → 9 条，全量 **447 / 447 / 0**。
- 实测 magpie-bun 内首调 341ms 拿到 1362B `v3:` token；仍**没有**向 WorkBuddy 上游发聊天请求。

---

# Release v0.6.19

**WorkBuddy 5.14.2 设备风控对齐（X-Device-Token / X-Device-Token-Error）**（2026-12-31）

0.6.18 后第一发真机请求 200、第二发即被网关 401 并 `12153 refresh token revoked`（账号被服务端登出）。倒查后按官方 `turing-device-token-worker.js` + `TuringDeviceTokenService` 重写 `turing.mjs`：

- 刷新间隔 4min → **5min**；失败退避由固定 30s 改为 **30s·2^(n−1)、封顶 5min**，成功清零。
- `fetchDeviceToken` 超时 15000 → **35000ms**；`configure` 补第 4 参 `keychainStorageEnabled=false`。
- 首次快照有界等待 2000 → **5000ms**（= `DEVICE_RISK_LOOKUP_TIMEOUT_MS`），且**只给进程内第一次请求**，之后只读快照不再赌。
- 失败不再静默省略：抛错/不可用 → `x-device-token-error: -100005`；空结果 → `-100004`；`WorkBuddyTuringSdk` 域整数码原样；token 优先于 error；error 只留可打印 ASCII、≤64 字符（与 `buildDeviceRiskHeaders` 同形）。
- 新增 `_internals.raw()/snapshot()/refresh()` 观测口；`workbuddy-turing` 测试 3 → 8 条，全量 **446 / 446 / 0**。
- 未再向 WorkBuddy 上游发聊天请求；真机只做 magpie-bun 下的 SDK 冒烟（105ms 拿到 `v3:` token，二次 0ms 缓存）。

---

# Release v0.6.18

**WorkBuddy 5.14.2 反风控同步**（2026-12-31）

桌面端自更新 5.14.2（build `5.14.2+git-37286fcc2f0`），CLI 从 2.185.0 升到 **2.191.1**；逆向新版 `app.asar` 与 CLI bundle 后同步 `cpa-workbuddy`：

- 版本串：`WB_APP_VERSION=5.14.2`、`WB_CLI_VERSION=2.191.1`；聊天 UA 变 `WorkBuddy/5.14.2 WorkBuddy/5.14.2 CLI/2.191.1`，`X-IDE-Version: 5.14.2`。
- CLI 2.191.1 新增的请求头已对齐：`X-Client-Version: 5.14.2`、`X-Client-Platform: windows`、`X-Client-Product: WorkBuddy`、`X-Feature-Module: ""`（`resolveFeatureModule` 只在 ideType+ideName 都是 `cli` 时给 `cli_local`，WorkBuddy 桌面给空串）。
- 逆向确认不需要带：`X-Channel-Type`（仅 telemetryClientInfo.channel 存在的 claw/automation 场景）、`X-Device-Id` / `X-Channel-Device-Id` / `X-Device-Name`（仅 `isDeviceReportPath` 设备上报路径）、`X-Model-ID`（仅搜索路径）。
- 设备风控仍是 `X-Device-Token`：CLI `applyDeviceRiskHeaders` → `DeviceRiskHeaderProvider`，`DEVICE_RISK_LOOKUP_TIMEOUT_MS=5000`，缺 token 时回 `X-Device-Token-Error`。Turing SDK 升级（`TuringShieldSDK.dll` 2014760B、`turing_sdk.node` 162072B），channelId 仍 109144；实测 `configure(109144,"WorkBuddy","5.14.2")` + `fetchDeviceToken(...)` 122ms 返回 1242B `v3:...`，插件自动发现 5.14.2 目录无需改配置。
- 测试补 1 条 5.14.2 头断言，全量 **441 / 441 / 0**。

---

# Release v0.6.16

**magpie-cpa-multi-plugins** — 把 cpa-multi-plugins（CLIProxyAPI 的 Go 插件集合）移植成 magpie 供应商插件。一个包、五个供应商、五张卡。

## 这版有什么

| 供应商 | provider id | 登录 | 每日签到 / 领取 |
|---|---|---|---|
| CPA MiMo 小米 | `cpa-mimo` | 小米 OAuth · 粘贴 API Key · 粘贴桌面登录态 | — |
| CPA Qoder | `cpa-qoder` | 设备码 ×2（CN/Intl）· PAT ×2 | — |
| CPA Trae | `cpa-trae` | OAuth ×3（CN/SOLO/Intl） | ✅ 每日签到（CN/SOLO） |
| CPA CodeBuddy | `cpa-workbuddy` | OAuth ×3（按 realm） | ✅ 每日签到（CN） |
| CPA ZCode | `cpa-zcode` | CLI OAuth ×2 → KeyResolver | ✅ 免费额度领取 + 自动过验证码 |

## v0.6.16 变更

**WorkBuddy 5.13.2 反风控同步**（2026-12-21）：

- X-IDE-Version 5.13.1 → **5.13.2**；CLI 仍 2.185.0；CLI 的 X-Agent-Core/Runtime/Type 保留。
- 逆向 5.13.2 的 TuringShieldSDK.dll：新增 `X-Device-Token`（v3 设备风控 token），
  插件复用本机 WorkBuddy 的 native SDK 生成，缓存/预热/2 秒预算/不可用省略。
- 注入聊天、额度、签到、/v3/config；按 product realm 匹配。
- 全量 441/441/0。

## v0.6.15 变更

**Start Plan 403 修复 + 流取消**（2026-12-19）：

- 403 的来源：读 Start Plan 余额瞬断被缓存成 false 60 秒 → 请求掉到 coding 路径
  返回 1113「没有资源包」；该账号实际还有 2446 万 token。
- 资格判断改三态；unknown 时先试 Start Plan 再回退 coding；确认有 Start Plan 时
  失败不再回退 coding（避免 3008 被伪装成 403/1113）。
- Start Plan SSE 支持下游 cancel 传导到上游，避免 3008 in-flight 泄漏。
- 新增 2 条测试；全量 437/437/0。

## v0.6.14 变更

**Trae 签到重试 + 旧限流通知清理**（2026-12-19）：

- 卡片「429 限流 · 12月18日 18:45 起」是 12-18 4011 时代留下的 limit-notice；
  7 个账号经插件实测已全部 200（设备形状修复生效），旧通知已从 limit-notices 清掉。
- 签到：9074「当前参与用户太多」和 EPROTO/TLS 瞬断最多重试 3 轮（每轮换新设备号）；
  1001 登录失效不重试。7 个账号现均已签到成功/今日已签。
- 新增 1 条测试；全量 436/436/0。

## v0.6.13 变更

**Start Plan 缓存排查 + 工具定义稳定化**（2026-12-19）：

- 核实：插件正常上报 `cache_read_input_tokens`；经 magpie 受控实验记录到
  `cache_read: 3648`。12-18 的 0 来自「DSH system/tools 每轮变化」+「网关缓存不稳定」。
- `buildStartPlanBody`：tools 按 name 排序、input_schema 按键名递归排序，
  减少等价工具集的字节差异。
- 保留调用方 system 折进官方第三块（移出会破坏大前缀缓存）。
- 全量 435/435/0。

## v0.6.12 变更

**Start Plan 聊天通道**（2026-12-18）：Start Plan 额度不走 coding-plan 的
OpenAI 兼容网关（1113），改走官方 Anthropic Messages 网关
`{ZAI_API}/zcdoe-plan/anthropic/v1/messages` + plan JWT + 官方 system 块/头族。
新增 `startplan.mjs`：资格判断、OpenAI→Anthropic 请求变换、SSE/JSON 响应转换、
thinking/tools/usage 映射；未命中 Start Plan 时自动回退 coding 路径。
实测 glm-5.4 非流式与流式均 200。新增 6 条测试；全量 435/435/0。

## v0.6.11 变更

**Start Plan 额度显示**（2026-12-18）：领取后的额度在
`billing/balance` 的 `data.plans[].entitlements[]`，旧代码只看 `balances`，
所以卡片显示「没有额度包」。

- 解析 `plans[]`：待生效显示「+100,000,000 token · 23:00 生效」+ 0 可用钱包；
  生效后优先 balances，缺失时按 grant 兜底；套餐名显示 ZAI WEEKEND BUILD。
- 新增 3 条测试；全量 429/429/0。

## v0.6.10 变更

- `checkin.mjs`：本轮有 plan 领取成功时，清掉其它候选留下的 captcha 冷却，
  避免「已领到却显示 10 分钟冷却」。
- 全量 426/426/0。

## v0.6.9 变更

**Z.ai 领取遇到 3007 换新码重试**（2026-12-18）：

- 21:10 多账号连领 3/5 成功；2 个账号带码仍回 3007 Captcha verification failed。
- `claimPlan` 最多 3 轮：3007 就重新铸码再试（每次新 Edge 窗口）。
- 新增 1 条测试；全量 426/426/0。

## v0.6.8 变更

**Z.ai 领取补回 X-Device-Mid**（2026-12-18）：21:00 活动开放后领取返回
3001 Invalid request parameters；对照实测缺的是 X-Device-Mid——不带 3001，
带（由 uid 稳定派生）即 HTTP 200 code=0 领取成功。

- `claimHeaders` 加 `X-Device-Mid: deviceMidFor(uid)`。
- 更新测试；全量 425/425/0。
- 实测 tvav3y 领取成功（zai-v3-start-plan-1218-e38c / upl_2133910683302490112）。

## v0.6.7 变更

**Z.ai 签到验证码铸造稳定性**（2026-12-18）：

- Node 先下载阿里云验证码 SDK（3 次重试）→ 内联脚本注入页面，绕开 Edge
  访问 o.alicdn.com 偶发的 ERR_CONNECTION_RESET。
- 同源轻量落地页 /robots.txt + 等 document.body/head 就绪；Edge 直接带 URL 启动。
- 实测连铸 5 次 5/5 成功。
- 保留 0.6.6 的瞬时重试 + 动态验证码配置；全量 425/425/0。

## v0.6.6 变更

**Z.ai 签到验证码铸造**（2026-12-18）：偶发 `sdk-load-failed` 导致签到失败——
复现确认是 Edge 加载阿里云验证码 SDK 时网络瞬断（ERR_CONNECTION_RESET /
ERR_SSL_BAD_RECORD_MAC_ALERT），随后重铸两次均成功。

- 铸造增加瞬时失败重试一次（`sdk-load-failed` / timeout / 网络错）；
  `sdk-fail` / `clicked-no-success` 不重试。
- `claimPlan` 路径也使用 `client/configs` 动态验证码配置。
- 新增 2 条测试；全量 425/425/0。

## v0.6.5 变更

**WorkBuddy 提示词缓存**（2026-12-18）：

- 根因一：每个请求都新铸 `X-Conversation-ID`，而上游缓存按会话算 →
  永远 miss、全额计费（实测 hit 0 / credit 0.09 vs hit 2304 / credit 0.01）。
  现在会话 id 稳定：入站 session 头 → 第一条 user 消息 → 按账号，
  每账号 salt 落盘，重启后不变；同一次发送的多步共用 request id。
- 根因二：`normalizeUsageFrame` 丢弃上游缓存字段 → 命中也是 0。
  现在归一成 `prompt_tokens_details.cached_tokens` / `cache_write_tokens`
  （附 `cache_miss_tokens`、`credit`），DeepSeek/Anthropic 两种拼写都认。
- 实测：同一对话第二次起 cached=1024、credit 从 0.05 降到 0.01。
- 新增 9 条测试；全量 423/423/0。

## v0.6.4 变更

**Trae 4011 的真因：设备形状**（2026-12-18）。Trae CN 模型服务要
`x-device-id` = 15 位数字、`x-machine-id` = 64 位 hex；本插件历史版本发
16 位 + UUID，被答流内 `code 4011`（同一账号官方 App 正常）。同一账号同一请求换
派生 15/64 立刻 200。

- 新增 `device.mjs`：形状判定、按 uid 稳定派生 15/64、偏好落盘（不含 token）。
- 新登录直接铸 15/64；Intl 保持 19/32。
- 存量旧形状账号：4011 时用派生设备重发一次，成功即记住并长期使用；
  派生也失败则记 blocked，不再多打上游。
- 4011 文案改为「已按客户端形状重试过仍被拒」。
- 实测：修复前 7/7 账号 4011；修复后 5 个立刻 200。
- 全量 414/414/0。

## v0.6.3 变更

**Qoder 额度**（2026-12-18）：

- 额度/计划请求加网络重试（最多 3 次，只重试无 HTTP 响应的 EPROTO/ECONNRESET 等），
  避免全局代理瞬时故障直接显示「额度接口不可达」。
- 5 个 qoder 账号直连实测均为 Free 套餐、userQuota 0/0、isQuotaExceeded=true；
  0 额度时明确提示「账号本身额度为 0，接口正常」，不再误报「没有可读积分池」。
- 新增 2 条测试；全量 407/407/0。

## v0.6.2 变更

**Z.ai 登录链路网络重试**（2026-12-18）：BigModel CLI 登录完成后偶发
`EPROTO: The TLS handshake failed`——实测是全局代理对 `bigmodel.cn` 的瞬时
TLS 握手失败（同主机第二次请求即 200）。

- 登录业务链加 `reqRetry`（最多 3 次，只重试无 HTTP 响应的网络错误；
  HTTP 4xx/5xx / 业务码不重试）：z/login、getCustomerInfo、api_keys 列表/创建、
  copy、access_tokens。
- 新增回归测试；全量 405/405/0。

## v0.6.1 变更

**修复 cpa-zai 登录**（2026-12-18）：上游已下线 `/api_keys/copy`（返回
HTTP 200 code=404「接口不存在」），按社区 zai 插件与 z.ai CLI 4.0 的做法改走
**project access token**：

- copy 403/404 时 POST `.../api_keys/{apiKeyId}/access_tokens`
  （`clientType:"zcode"`、`clientVersion` 跟随当前 4.2.1），用返回的 `accessToken`
  当 Bearer；记录 `expiresAt/expiresIn`。
- auth 增加 `credentialMode:"project-token"` / `apiKeyId` / `orgId` / `projId` /
  `baseToken`；`expires` 交给宿主，`auth.refresh` 在到期前重新申请（提前 2 分钟）。
- loader 对项目访问令牌跳过 V4 签名；BigModel 仍保留裸 key 兜底。
- 全量 404/404/0。

## v0.6.0 变更

**额度抓取对齐 magpie 社区实现 + 社区图标名**（2026-12-18）。

- WorkBuddy：主路径改为社区 `/billing/meter/get-user-resource-summary`（无 /v2），
  meter 请求头对齐 WorkBuddy 客户端；按 CreditGroups 拆 Credits / Extra credits /
  Total credits（前两条 aside），Prepaid credits 钱包，企业 meter 与旧 /v2 明细双兜底。
- Trae：`ide_user_ent_usage` body 改为 `{require_usage:true, req_source:0}`；
  额度窗口补 `free` / `resetsAt` / `runsOutAt` / `runsOut`；
  4011 限流改为 HTTP 429 `rate_limit_error`。
- 图标：五个 provider 改用 magpie 内置的社区图标（从 yetone/magpie 内置 SVG 光栅化为 PNG 内嵌）
  `workbuddy-color` / `trae` / `qoder` / `mimocode` / `zai`。
- 新增/更新测试；全量 402/402/0。MIT 归属见 NOTICE.md。

## v0.5.2 变更

**Trae 签到修复**（2026-12-18）。

- `x-device-id` 改为每次签到尝试生成全新 16 位数字串（源 v0.12.65+ 的 NewCheckinDeviceID）；
  不再用登录 deviceId（登录 deviceId 会 9074）；同一轮 status→claim→回查配对同一 did。
- 探测顺序改为 body 外层 × scheme 内层；9074 不再被 Bearer 的 1001 覆盖成登录失败。
- 444 边缘拒绝重试一次；HTTP 非 2xx / 非 JSON 不再当作 code=0。
- 新增 6 条 trae 签到测试；全量 399/399/0。

## v0.5.1 变更

**Trae CN 3.4.38 版本串对齐**（源插件 0.12.87，DLL 2026-12-18 14:47 更新）。

- `CN.ideVersion` 3.4.25 → **3.4.38**（x-ide-version / UA / OAuth 全部跟随）
- 新增独立的 `CN.ugIdeVersion`，并补到 **3.4.38**（源里 ug 系 App-Version 3.4.25 时漏同步；
  本次一并补上；ugHeaders 的 app-version 改用它）
- `IdeVersionCode` 保持 20260820；头族/协议无变化

## v0.5.0 变更

**重新对齐 cpa-multi-plugins 当前源码**（作者自维护，已无外部上游）。当前对齐版本：
workbuddy **0.9.68** / qoder **0.8.70** / trae **0.12.86** / zai **0.4.5** / mimo **0.2.18**。

- **WorkBuddy**：官方 5.13.1 / CLI 2.185.0；新增 X-Agent-Core/Runtime/Type、X-Tenant-Id；
  CN 会话 message-id 32-hex；onlyReasoning 模型 effort 默认值；reasoning_content 回填；
  cache_retention=long；历史 reasoning 折叠改 opt-in；带横线 11-128 识别；11-18 累积脱敏
- **Qoder**：COSY/billing/UA 对齐官方 0.6.9；**新增 10605 排队票据重试**（队头快速重试、
  浅队列耐心等待、深队列快速失败、每模型 pacing）；**code 115 agent 限额** 429 可读错误
- **Trae**：缓存 usage 维度透传（cache_* + prompt_tokens_details）；DSH 开场句脱敏；
  444 边缘拒绝请求级；可选本地应答缓存（TRAE_CACHE=1，默认关）
- **ZCode**：identity 4.2.1 + X-Os-Version；GLM-5.4 回目录；**领取防风控护栏**
  （3012 全局 10min edge hold + 账号指数 hold，3002 指数 hold，账号间 45s 串行，冷却期不发请求）
- **MiMo**：0.2.18 仅 host-owned 字段变化，协议无改动

## v0.4.4 变更

**按 magpie-plugin-creator skill 规范化（0 fail 0 warn）**，核心功能零改动：

- **包名** `magpie-cpa-multi-plugins` → **`@cpa/cpa-multi-plugins`**（skill 硬规则 @author/name）
- **补 repository** 字段（消 warn：npm 卡片显示）
- **registry.json 升到 version:1 标准形状**（skill `check-registry` ✓）
- **沙箱实测装上**：`accept-plugin` ✓，五张卡全部加载（3/15/14/6/11 个模型）
- 隐私扫描 4 条命中全在 upstream 只读快照（不进发布物，解压验证过）

## v0.4.3 变更

**Trae CN 3.4.25 版本串对齐**（官方 11-24 构建自更新，dj 插件 0.12.85）。逆向结论连续第三次
一致：头族/协议零变化，只有版本串漂移。harness.dll 的必填头清单不在插件 chat 通路上，不补；
`IdeVersionCode` 保持 `20260820`（3.4.25 的 20250325 是另一套编码体系）。

- `CN.ideVersion`: `0.1.61` → **`3.4.25``（UA / x-ide-version / OAuth 全部同源跟随）
- Intl 独立（`Trae/3.5.66`）不变

## v0.4.2 变更

**WorkBuddy 5.12.1 头族对齐 + 渠道模型表更新**（官方桌面端 11-28 18:04 自更新 5.12.1）。
逆向确认：头族构造与 5.11.3 逐字节一致，**只有版本串漂移**（app 5.11.3→5.12.1、
CLI 2.176.0→2.181.0）。陈旧客户端代次本身就是风控信号。

- **版本串**：聊天 UA `WorkBuddy/5.12.1 WorkBuddy/5.12.1 CLI/2.181.0`；
  `x-ide-version` 5.5.6 → 5.12.1；登录端点 UA 不变（不随桌面版漂移）
- **网关头族补全**（旧移植缺失）：`X-Private-Data` / `x-codebuddy-request` /
  `X-Agent-Intent: craft` / `X-Agent-Purpose: conversation` / `acp-connection-id` /
  trace 家族（traceparent + b3 + X-B3-*）——全部 blank-only
- **会话头换 v4 uuid**（对齐客户端 crypto.randomUUID 语义）
- **模型表**：`auto` / `hy4-preview` 已被上游下架（11102），移除；`glm-5.4` 进 CN 目录，加入

## v0.4.1 变更

**免费额度领取适配 4.0.0 —— 按日期枚举探测**。领不到的根因不是 4.0.0 改了接口，而是：
三条发现通道（`marketing/touch`、`billing/preview`、`client/configs`）对活动**全部静默**
（3.17.2 / 3.18.2 / 3.19.1 / 4.0.0 四个版本都空）——活动只挂客户端横幅，
所以 **discovery 全空 ≠ 没有活动**。

- **按日期枚举 plan_id**：`zcode-v3-start-plan-MMdd` 与 `-wk-MMdd`（wk- 时有时无，
  三期三种写法），顺序 今天 → 次日 → 前日，日期按北京时间算
- **每个候选现铸一个新码**（码一次性），铸造次数默认上限 4 次；
  `ZCODE_CLAIM_PROBE_DAYS` / `ZCODE_CLAIM_MAX_MINTS` 可调
- **3012 = 账号风控**（不是客户端证明、不是登录失效）：立刻停手，不再试下一个日期，
  报错明确提示「隔几小时或明天再试」
- **头对齐官方**：claim 不发 `X-Device-Mid`；preview 只要 Authorization，版本/平台走 query
- **验证码配置动态读** `client/configs.captcha`（官方要求三值皆非空），读不到退回内置常量

## v0.4.0 变更

**软版本门 / 空确认包守卫**（同步上游 zcode 0.4.0）。官方桌面端 4.0.0（11-23 发布）之后，
网关对**旧版号**的请求回 `HTTP 200 + {"code":0,"msg":""}` —— 没有 content、没有 usage。
200 看起来是成功，宿主不会重试，客户端只看到**空回答**。实测同一账号同一文案：
3.17.2 → 空包（2/2）；4.0.0 → 完整响应（2/2）。

- **identity 版本 3.18.2 → 4.0.0**：这是活动可见性（≥3.18.2）与空确认包（≥4.0.0）两道软门共用的开关
- **空确认包识别**：200 + 有 code + 无 content → 映射成 503 可重试（原 200 留在 `X-Upstream-Status`），
  报错文案直接提示升级 identity_version；`code != 0` 走业务码分档（新增 1005 额度用尽 → 模型级 403）
- **流式与真补全完全不受影响**：SSE 直接放行，检查用 `clone()` 不消费原响应体
- **GLM-5.4 不进目录**：4.0.0 权益只有 `glm-5.3-flash`，直打 glm-5.4 → 1005 exceed quota limit

## v0.3.0 变更

**每账号并发闸门**（同步上游 zcode 0.3.2）：同一账号同时只跑 1 个请求（默认），超出的排队最多 60s，
等不到返回 busy 让宿主换号——账号不会被记冷却。原因：ZCode 套餐端有并发软上限（上游 3008-3010），
同一账号并发打满会被拒/掉速。可用环境变量 ZCODE_MAX_CONCURRENCY / ZCODE_MAX_CONCURRENCY_WAIT 调整
（cap=0 不限流）。

## v0.2.1 变更

**同步上游 zcode 0.3.1（GLM 400/1214 修复）**：

- **role 归一**：`developer`（OpenAI 对 system 的新别名）→ `system`；孤儿 `tool`（无 tool_call_id）→ `user`；空/未知 role → `user`。GLM 对 role 信息校验严格，这些形状会直接 400/1214
- **内容门清洗**：五条规则（大小写/标点容错）清洗 system + 每条 message 的 content/reasoning/tool_calls 参数，防上游网关按特征短语整请求拦截（405 + biz 3012）。无触发短语的 body 逐字节不变
- **重试路径修复**：401 VERIFY_* 重签/裸发的重试改用清洗后的 body——原来从第二次起会把触发短语带回线上

**v0.2.0 功能**（上一版）：

- ZCode 免费额度领取（活动/周末/Start Plan 三通道发现 + 逐个领取 + 3007 自动过验证码——CDP 直驱本机 Edge，零 npm 依赖，实测 4.2s 拿到 param）
- WorkBuddy（CN）/ Trae（CN/SOLO）每日签到——magpie 每天北京时间自动调一次，卡片「签到」按钮同一个动作

**v0.1.x 审查修复**：39 个 bug（P0×2 / P1×24 / P2×13），含 Qoder COSY 签名 `.undefined`（全废）、MiMo 登录失效降级成模型错误、ZCode 账务 URL 漏 `/api/v1`、Trae 认证头用错等，完整清单见 [docs/audit.md](./docs/audit.md)。

## 安装

```
magpie plugin add <解压后的文件夹>
```

> 用**文件夹**形态安装（Release 里的 `cpa-multi-plugins-0.6.17-plugin.zip` 解压即得）。
> 部分 magpie 版本对 `.tgz` 直接安装有「提示成功但没装上」的 bug。

## 验证

```
node --test          # 393 条，全程不出网
node scripts/check.mjs
```

## 已知边界

- 非官方插件：上游接口随时会变。每个供应商目录的 `docs/port/ 下的台账` 写了「已知脆弱点」
- 本包的验证全部离线（fake fetch / mock）；真实账号的端到端登录/对话/签到未在开发机上跑过
- ZCode 自动过验证码需要本机装有 **Microsoft Edge**（可见窗口弹约 4 秒）；没有 Edge 时验证码活动会提示去官方客户端手动领
- 签到是宿主调度的：magpie 每天（北京时间）自动调一次，失败当天重试

## 许可

MIT。协议层最初移植自 MIT 的 [mmqz/cpa-multi-plugins](https://github.com/mmqz/cpa-multi-plugins)（历史快照 `d5c0d01`，见 [docs/fork.md](./docs/fork.md)）；**当前实现由作者自维护的 cpa-multi-plugins 同步更新（已无外部上游，workbuddy 0.9.68 / qoder 0.8.70 / trae 0.12.86 / zai 0.4.5 / mimo 0.2.18）**。逐条出处见 [NOTICE.md](./NOTICE.md)。


## 资产与校验

| 文件 | 用途 |
|---|---|
| `cpa-multi-plugins-0.6.17-plugin.zip` | **用户装这个**：解压得到文件夹，`magpie plugin add <文件夹>`。内含 INSTALL.txt |
| `cpa-multi-plugins-0.6.17.tgz` | npm 形态（`magpie plugin add <path.tgz>` 或 npm 依赖）；注意部分 magpie 版本对 tgz 直装有 bug，优先用 zip |
| `cpa-multi-plugins-0.6.17-source.zip` | 源码包（GitHub 源码形态，无 upstream 快照与构建产物） |

### SHA256

见 Release 资产里的 `checksums.txt`（在下方列出最终哈希；本文件打进包内，包内副本的哈希表会与最终资产不一致，所以以 Release 页的 checksums.txt 为准）。
