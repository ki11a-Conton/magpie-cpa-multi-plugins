# trae → magpie 移植台账

源：`upstream/cpa-multi-plugins/plugins/trae`（Go，只读）
产物：`src/providers/trae/**`，provider id `cpa-trae`，显示名 `CPA Trae`
测试：`tests/trae-plugin.test.mjs`、`tests/trae-chat.test.mjs`、`tests/trae-errors.test.mjs`（共 31 条，登录用**真回环监听**、上游全假 fetch，不出网）

---

## 〇、三条谱系：哪条是真的能走通的

源的 `login_variant` 是三选一配置；magpie 用三个登录按钮表达同一个意思。

| 谱系 | client_id | 聊天协议 | 本移植的状态 |
|---|---|---|---|
| **cn**（Trae Code CN） | `ono9krqynydwx5` | `POST /api/agent/v3/llm_utils_chat`（IDE SOLO SSE） | **✅ 完整 T1：登录 / 续期 / 对话（流式+非流式）/ 目录 / 额度 / 错误分流全部落地并测试** |
| **solo**（Trae SOLO CN / Trae Work CN） | `en1oxy7wnw8j9n` | 同上（v0.12.79 起两条谱系共用 `solo_work_lite` 通道） | **✅ 完整 T1**：与 cn 共用同一套代码，差异只有 client_id / `auth_from` / `DeviceInfo.PlatformCode`（`headers.mjs`、`login.mjs`、`context.mjs` 里各一处），有专门测试 |
| **intl**（Trae Intl） | `ono9krqynydwx5` | `POST /chat_sessions` + `GET …/events`（Web SOLO remote） | **✅ T1 主路径已落地并测试**：登录 / 续期 / 对话（plan_item 累积拆增量）/ 目录（`-intl` 命名空间）/ 额度（v1 pay）/ 错误分流。**未做**：Intl 的 messages 只做文本展平（无多模态）、无 `userTag`（USTTP）区分 |

> 结论一句话：**CN 与 SOLO 是「真的能走通」的那两条**（同一套代码，两个 client_id）；Intl 是完整第二实现但未做 USTTP 分支与多模态，见 §三。

---

## 一、逐文件对应

| 本目录 | 源文件（行号） | 移植了什么 | 没移植什么 |
|---|---|---|---|
| `context.mjs` | `upstream/constants.go:4-42`、`upstream/variant.go:32-118`、`variant.go:16-90`、`intlupstream/client.go:28-178` | 三条谱系的 host / client_id / function / platformCode / auth_from；模型命名空间（`-intl`）；静态模型表（CN 14 条 = `main.go:749-766` 的 2026-09 快照，Intl 6 条 = `intl_main.go:310-320`） | `IdeVersion` 的配置化（写死 0.1.61 / 20260820） |
| `headers.mjs` | `upstream/headers.go:13-145`、`intlupstream/client.go:143-158`、`intl_pay.go:113-139` | IDE SOLO 的 17 个 X-* 头、积分请求的 VSCode 插件进程画像（含 `X-Request-Id` / `X-TT-Trace-Id`）、Intl Web 头（Origin 校验）、OAuth 头 | 签到用的双 scheme 探测（`ugCheckinSchemes`）——签到不在本轮 |
| `payload.mjs` | `upstream/payload.go:21-356` | `PrepareBodyResolved` 的白名单输出：messages 文本块化、`tool_calls.function`→`function_call`、孤儿 tool 结果剔除、`config_name`/`model` 剥后缀、`tools[].function.parameters` 序列化成字符串、`tool_choice` 归一、`max_tokens` 缺省 1e6、`reasoning_effort` 透传规则 | `payload_diag.go` 的指纹日志 |
| `solosse.mjs` | `upstream/solosse.go:36-144`（事件归一）、`sse_convert.go:18-138`（→OpenAI） | `metadata/timing_cost/output/extra_info/token_usage/done/error` 七种事件的解析与转换；`tool_calls.function_call`→`function` 并丢掉 `namespace`/`partial_arguments`；首帧守卫；非流式聚合 | `solosse.go:184-268` 的 `Aggregate`（等价逻辑在 `soloOnce`）、`Stream`/`StreamWithError` 的 http.ResponseWriter 直写 |
| `intl.mjs` | `intlupstream/client.go:160-568` | `resolveMode` / `flattenQuery` / `commonParams` / `createSession` / `events` 流 / plan_item 累积思考拆增量 / 非流式聚合 | `userTag`（USTTP）分支、`Auth.WebID/BizUserID/...` 的完整来源（我们从 metadata 读，缺就留空） |
| `errors.mjs` | `upstream/client.go:101-190`（`Classify` / `MsgIndicatesInputTooLarge`）、`upstream/solosse.go:59-106` | 业务码分流：1005/4008 → 402；4001 → 404（模型级、请求级）；4023 → 404；输入过大 → 400；401 → 401；429 → 429；5xx → 503 + `X-Upstream-Status` | 宿主的按状态冷却（magpie 自己做） |
| `login.mjs` | `main.go:905-1011,1308-1560`、`oauth_fallback.go:31-150,336-350`、`intl_main.go:500-640`、`intl_oauth_fallback.go:34-266`、`device_identity.go` | PKCE（verifier/challenge）、`GetLoginGuidance` 多端点 + 降级、19 参数的 authorization URL（顺序与编码逐条对齐，`auth_callback_url` 不编码）、**本地回环监听**（`/start` 落地页 302 到登录页 + `/authorize` 收回调；厂商页面硬校验回调形状）、`ExchangeToken`（多源回退、Volcengine 错误码短路）、`GetUserInfo`、EC P-256 设备密钥对（SPKI/PKCS8 PEM）随凭证落盘 | 设备身份的**落盘复用**（`device_identity.go` 按账号派生 + 持久化到 `.trae-device-identity-*.json`）——我们把身份放在账号 metadata 里由宿主持久化；资源路由回调（`oauth_callback.go` 的 `/v0/resource/...`，源里已废弃，因为页面只认 127.0.0.1） |
| `refresh.mjs` | `upstream/client.go:246-395`、`intlupstream/client.go:574-640` | `ExchangeToken` 的 refresh 分支（`{ClientID, RefreshToken, ClientSecret:"-", UserID:""}`）、多源候选、三种时间口径归一（秒/毫秒/相对秒）、合并语义、串行 | 15 天 JWT 签发时间的轮换提示（`issuedTooLong`） |
| `models.mjs` | `upstream/client.go:440-551`（`get_detail_param` + 三类过滤 + 死键名单）、`intlupstream/client.go:698-739` | CN 目录拉取与过滤（`is_invisible_to_user` / 空 display_name / `config_switch=false` / solo_agent-only 死键）、Intl `GET /models`、按谱系给目录、快照降级、静态兜底 | `models_groups.go`（按谱系分组的管理 API）、`models_persist.go`（把目录写进凭证文件）、`models_exclusion.go`（宿主的 excluded-models 配置） |
| `usage.mjs` | `upstream/client.go:947-1184`（`UserEntUsage` / `CreditsPoolUsage` / `FastRequestUsage`） | 积分池口径（Σ max(limit−amount,0)、`-1` = 不限）、可见性过滤、快请求次数窗口、Intl v1 pay | `ide_user_pay_status` 的套餐 detail/额度明细、签到钱包（`checkin_credits`） |
| `loader.mjs` | `upstream/client.go:408-438`（`ChatStream`）、`intlupstream/client.go:255-568` | `/chat/completions` 路由：按模型 id 的谱系选通道 → 谱系错配给 403 模型级 → 改写 → 发 → 转换；5xx 本地重试一次 | 执行器层的账号调度/冷却/错误累计（`pool/`、`scheduler/`） |
| `util.mjs` | `helpers.go:30-103` | PKCE、uuid-v4、请求 id、设备 id、宽松取串、截断 | `devicekey.go` 的签名（`SignDeviceProof`）——上游只要求上传公钥 |

---

## 二、T1 完成度

| 项 | 状态 | 说明 |
|---|---|---|
| `config` + 静态模型表 | ✅ | 20 条（CN 14 + Intl 6），对象形状；未登录时按 CN 展示（`provider.models` 无 auth → 该谱系静态子集） |
| 登录 | ✅ | 三个按钮。`authorize()` 只等一次**本地 bind**：`GetLoginGuidance` 在后台发起，浏览器先打开本机落地页 `/start`（302 到厂商登录页；guidance 失败则降级默认 host，源里同样降级）；`callback()` 等回环回调 + 换 token + 取账号。设备密钥对随凭证存储 |
| 续期 | ✅ | `ExchangeToken` refresh 分支，串行 + 合并语义（设备身份不丢）；4xx → `signIn: expired` |
| 请求路径 | ✅ | CN：`llm_utils_chat`（body 白名单 + 17 头）；Intl：`chat_sessions` + `events`。流式/非流式两种客户端形态都覆盖 |
| 错误分级 | ✅ | 谱系错配 403（模型级）、4001 404、1005/4008 402、过大 400、401 401、429 429、5xx → 503 + `X-Upstream-Status`；流内错误在正文前到达时**转成真状态码**而不是空回答 |
| SSE 转换 | ✅ | SOLO 七事件 → OpenAI chunk（content/reasoning_content/tool_calls/usage/finish），Intl plan_item 累积拆增量 |
| 模型目录 | ✅ | CN `get_detail_param`（四类过滤 + 死键名单）/ Intl `GET /models`，快照 + 静态降级 |
| 额度 | ✅ | 积分池 + 快请求窗口；不限量（`-1`）时只给文字说明、不造占比窗口 |

---

## 三、未移植清单（明确不做，或只做了一半）

| 源文件 / 功能 | 状态 | 为什么 |
|---|---|---|
| `pool/`、`scheduler/`、`scheduler_pick.go`、`heal.go`、`main.go` 的账号调度主体 | ❌ 宿主已做 | magpie 自己轮询/故障转移/并发/冷却 |
| `management.go`（61KB）、`intl_management.go`、`panel.html`、`intl_panel.html` | ❌ T3 | 面板与管理 API |
| `pending_persist.go`、`adopt.go`、`authfile.go`、`variant_file.go`、`models_persist.go` | ❌ 宿主已做 | 账号文件与迁移 |
| 签到（`CheckinStatus` / `CheckinClaim` / `ugCheckin*`，`upstream/client.go:553-945`） | ❌ T2 未做 | 契约复杂（双 scheme 探测 + `req_source` 谱系匹配 + 9074 语义 + 设备维度去重），且不知道 `req_source` 校验会不会收紧；不声明 `checkin` 就不会显示按钮 |
| `intl_pay.go` 的 `ide_user_pay_status` / 套餐 detail | ⚠️ 只做一半 | 只移植了 `ide_user_ent_usage`（积分池），没移植 pay_status 的套餐明细 |
| Intl `userTag`（USTTP 账号走 `grow-normal.traeapi.us`） | ⚠️ 只做一半 | 回调里的 `userTag` 会解析并带上，但换 token 的候选顺序没有按 tag 重排 |
| Intl 多模态（图片输入） | ❌ 未做 | 源里也是「保守透传未实测」；`flattenQuery` 只展平文本 |
| `device_identity.go` 的按账号派生 + 文件持久化 | ⚠️ 替代实现 | 源从 `uid` 派生稳定 did/mid 并落盘到 `authDir`；本移植每次登录新铸并放进账号 `metadata`，由宿主持久化。语义差别：同一账号重登会换 did |
| `upstream/bound_exchange.go`、`intlupstream/fallback.go`、`upstream/fallback.go` | ❌ 未做 | 多源绑定的连通性缓存；我们用「每次按顺序试」的朴素版本 |
| `usage_note.go`、`intl_main.go` 的 usage 备注、`intl_management.go` 的活动面板 | ❌ T3 | 纯展示 |
| 模型别名 / host 前缀解析（`resolveUpstreamModel`、issue #18） | ⚠️ 部分 | 我们直接信任宿主传来的 model id（magpie 不做 CPA 那种凭据前缀），所以只需剥本插件的 `-intl`/`-solo` 后缀 |
| `split_build.go`、`configparse.go` | ❌ 不需要 | CPA 构建期/配置解析 |

---

## 四、实测依据 / 验证 / 脆弱点

### 依据
- 协议事实：`docs/PROTOCOL.md` §trae-intl、§trae-cn、§trae-solo-cn；「关键实现注意点 · Trae 系」（`solo_work_lite` 唯一活值、`req_source` 谱系、签到契约）
- 代码事实：`upstream/constants.go:4-42`、`upstream/variant.go:32-118`、`upstream/headers.go:13-145`、`upstream/payload.go:21-356`、`upstream/client.go:101-190,408-551,1006-1184`、`upstream/solosse.go:36-144`、`sse_convert.go:18-138`、`intlupstream/client.go:28-568,698-739`、`intl_pay.go:60-149`、`main.go:905-1011,1420-1560,1585-1647`、`oauth_fallback.go:31-150,336-350`、`intl_main.go:500-640,1115-1210`
- 真实载荷：`*_test.go`（尤其 `payload_*_test.go` 的 body 形状、`stream_*_test.go` 的 SOLO 帧、`models_*_test.go` 的目录样本）

### 验证
```bash
node --test tests/trae-plugin.test.mjs tests/trae-chat.test.mjs tests/trae-errors.test.mjs
node scripts/check.mjs
```
- 登录测试是**真闭环**：`authorize()` 真的起 `127.0.0.1:<port>` 监听，测试自己扮演厂商页面去敲 `/authorize?authCode=…`，只把上游 HTTP 换成假的。
- 其余测试全假 `fetch`；不联网、不写盘（目录快照写在 `~/.cache/magpie`，测试里不会命中成功路径）。

### 已知脆弱点
1. **`llm_utils_chat` 的 function 取值**：全谱系写死 `solo_work_lite`（v0.12.79 实测唯一活值）。上游一旦放开/更换，这里是最先要改的一行。
2. **`IdeVersion` / `IdeVersionCode`（0.1.61 / 20260820）与 `X-App-Id`**：新模型（如 glm-5.3）靠版本号可见；版本落后表现为「目录里少几个模型」，不会报错。
3. **登录页回调形状**：`^http://127\.0\.0\.1:\d+/authorize$` 是 2026-09 对两个页面实测的硬校验。厂商若放宽/收紧，`openCallbackListener` 的路径要跟着改。
4. **`DeviceInfo.DevicePublicKey` 必填**：空值上游回 401/20405。密钥对由 Node 的 P-256 SPKI/PKCS8 生成，若上游要求特定曲线参数或签名，就得补 `devicekey.go` 的签名路径。
5. **`GetLoginGuidance` 端点表**与 **`ExchangeToken` 候选顺序**：都是 cockpit-tools 的实测表；换域名/加区域（如 USTTP）时要补候选。
6. **`get_detail_param` 的三类过滤与死键名单**：名单（`agnes-2.0-flash`/`agnes-agent-x`/`deepseek-v4-flash`/`deepseek-v4-pro`）是 2026-09 三账号实测；新死键会先被放行（表现为流内 4001 → 404，可降级，不会打死账号）。
7. **积分池口径**：`Σ max(credits_limit − credits_amount, 0)` 是官方 Web cashier 的公式；上游若改字段名（`credits_limit` → 其它），卡片会变成「没有可读额度」。
8. **Intl Origin**：`https://work.trae.ai` 必须与 JWT 会话来源一致，否则干净 401；换品牌/域名时 `context.mjs` 的 `INTL.webOrigin` 要跟上。

---

## 2026-12 同步（trae 0.12.86）

- `cache-usage.mjs`（`upstream/usage_cache.go` 移植）：token_usage 的
  cache_read/cache_creation_input_tokens（含 *_total 兜底）进入回包 usage，
  并补 prompt_tokens_details（CN + Intl）。
- `blocklist.mjs`（`blocklist.go` 移植）：DSH/DeepSeek Harness 开场句三种变体脱敏（CN + Intl）。
- 444 volc-dcdn 边缘拒绝：按请求级 400（不冷却账号）。
- `response-cache.mjs`（`response_cache.go` 移植，默认关）：TRAE_CACHE=1 时按出站 body
  缓存原始 SOLO SSE 并回放，命中改写为全量缓存命中；TTL/LRU/大小/scope 全部 env 可调。
- 未移植：`cache_breakpoints.go` 的调试计数、CPA 的面板/调度。

---

## 2026-12-18 同步（trae 0.12.87 / 官方 3.4.38）

- `IdeVersion` 3.4.25 → **3.4.38**（12-16 构建，buildVersion 2.3.119685）；
- 新增 `ugIdeVersion` 独立常量并补到 **3.4.38**（源里 ug 系 App-Version 在 3.4.25 时漏同步）；
- `IdeVersionCode` 保持 20260820；头族无变化（仅多一个无关的可选头
  X-Trae-Exec-Review-Capability，不在 chat 通路上）。


---

## 2026-12-18 trae 0.12.87 签到修复

- `x-device-id` 改为每次签到尝试新铸 16 位数字（含同一轮 status→claim→回查共用）；
- 探测顺序对齐源 client.go：body 外层 × scheme 内层，9074 跳过同 body 的 Bearer；
- 444 重试一次；HTTP 非 2xx / 非 JSON 作为错误（不伪装 code=0）。


---

## 2026-12-18 社区额度同步（对照 magpie-community trae 0.2.76）

- `ide_user_ent_usage` body 改 `{require_usage:true, req_source:0}`；
- 额度补 `free` / `resetsAt` / `runsOutAt` / `runsOut`（最早到期包）；
- 4011 统一 429 `rate_limit_error`；图标改 magpie 内置 `trae`。


---

## 2026-12-18 4011 真因：设备形状（16/32 → 15/64）

- Trae CN 模型服务对 `x-device-id` / `x-machine-id` 有形状要求：15 位数字 + 64 hex。
- 插件历史版本发 16 位数字 + UUID → 流内 4011（官方 App 同账号正常）。
- 处理：新登录直接 15/64；存量账号 4011 时用按 uid 稳定派生的 15/64 重发一次，
  成功则落盘复用（`~/.cache/magpie/trae-device/`），失败记 blocked 不再重试。
- 实测：7/7 账号 4011 → 修复后 5 个立刻 200；剩余属纯账号拒绝（plugins#2409 类）。
- 依据：magpie-community/plugins packages/trae README（0.2.71 起 15/64）。


---

## 2026-12-19 签到重试

- 9074「当前参与用户太多」是瞬时的：换新 16 位 deviceId 重试可成功（实测 2/3）。
- checkinHook 最多 3 轮；9074 / EPROTO / ECONNRESET / TLS 瞬断重试；1001 不重试。
- 旧 429 limit-notices 是 12-18 4011 的遗留，已清理。


---

## 2026-12-31 CN/SOLO 聊天迁移到 v5/generate（v0.6.23）

背景：2026-12-26 起 Trae CN 对非自家 App 的 `llm_utils_chat` 统一回
`403 {"code":4011,"access_rejected [U002]"}`（本机 pno SOLO 账号 + 同人 CN token
2026-12-31 复测，六项功能全 429；模型目录 `get_detail_param` 同 token 仍 200/57 条）。
改用官方客户端（3.4.44）走的 `POST /api/agent/v5/generate`（AES-256-GCM 密封）。

改动：
- 新 `src/providers/trae/v5.mjs`：密封 `sealV5/unsealV5`、v5 头集 `v5Headers`、
  请求体 `buildV5Body`（messages 展平 + tools → capabilities + effort → level）、
  流转换 `v5RoundEvents/v5ToSolo`（v5 事件 → 既有 v3 SOLO 事件）、`v5Send`
  （含 abort → `/api/agent/v5/stop`、停滞 `V5_STALL`）。
- `loader.mjs`：CN/SOLO 分支从 `fetch(llm_utils_chat)` 换成 `v5Send`；窥错 / 4011
  设备形状修复 / `response-cache` / `solosse` 的 v3→OpenAI 转换原样复用。
- `errors.mjs`：`responseForUpstream` 增加 `code 4023` → 404 `model_unknown`
  （v5 对未知模型回 HTTP 400 + 4023）。
- 插件开关（`auth.options`，供应商编辑器可切，默认开）：`agent_v5` —— 开：CN/SOLO 走 v5；关：走旧 `llm_utils_chat`。`definePlugin` 增 `options` 声明并把插件输入传给 loader。
- Intl 未动：`isIntlModel` 分流、`intl.mjs` 的 chat_sessions 路径与 `auto` 行为原样。

协议事实（2026-12-31 真实账号实测，`scripts/probe-v5-functional.mjs`、`scripts/probe-v5-plugin-path.mjs`）：
- 密封：32 B `BASE_KEY` 前 8 字节 XOR 8 B salt（hex → `x-request-pin`），AES-256-GCM，
  12 B nonce，AAD = `x-requested-at`（Unix 秒），`body = base64(nonce‖ct‖tag)`；
  AAD 改错 → `400 {"error":"crypto decrypt failed"}`。
- 头：`x-harness:1` 必带（缺 → `400 4001`）；身份头缺 → `401 1001`；版本 3.4.44/20261222。
- `function`：`solo_work_lite` 被 v5 接受且**原生暴露声明工具**（`metadata.allowed_tool_names`
  非空、`tool_call_delta.tool_name` 直接是客户端工具名）；`chat_v3` 只支持纯文本
  （`allowed_tool_names` 恒空，模型只能写 DSML 文本）；`solo_agent/_lite` 仍 403 4011。
- 工具声明：`available_tool_list=[names]` + `mcp_tool_names={client:[names]}` +
  `mcp_tools=[{server_name:"client", defer_loading_server_name:"client", tools:[{name,
  description, input_schema(JSON 字符串)}]}]`（缺 `mcp_tool_names` 不暴露任何工具）。
- 响应是明文 SSE；事件词表 `context_config/history/metadata/reasoning_delta/
  output_text_delta/tool_call_delta/token_usage/request_completion/error/...`；
  `parent_agent_run_id` 的子代理流丢弃；`/api/agent/v5/stop`（同密封）→
  `{"code":0,"message":"success"}`。
- 也观察到过一次“罐头期”（2026-12-31 早段）：v5 对任意请求回同一条 `User: hi` 的
  固定流（假 token 也 200）——随后恢复正常实时输出，脚本与测试都按实时行为写。

实测（本机 `pno` SOLO + 同人 CN token 两个账号，经插件 loader 全链路）：
文本流式 nonce 回显 ✓、非流式聚合 ✓、reasoning（17×23→391，reasoning_content 有值）✓、
多轮（暗号「紫色香蕉」）✓、工具调用（`get_weather` → finish=tool_calls → 工具结果回传后
「晴 3°C」）✓、流式 usage（prompt/completion/cache/reasoning 维度）✓、取消（abort）✓、
未知模型 → 400 `upstream_4023`（现归 404 `model_unknown`）、空提示 → 400；Intl 路径同 loader 200 ✓。
单测：`tests/trae-v5.test.mjs` 26 条（密封往返/AAD 绑定/头集/字段映射/展平/工具/
流转换/停滞/abort→stop/空对话/effort 边界/多模态拒绝/abort 早于 context_config）。
全量 482 pass / 0 fail；`check.mjs`、`verify.mjs` 绿。

审计修复（2026-12-31 续）：
- `reasoningLevelOf()`：未指定 / auto / none / off / default / 未知值返回 null，`buildV5Body`
  省略 `options.reasoning_effort_level`（不再一律 high）；合法档位仍映射 light/high/extra_high。
- `messageText()`/`flattenTranscript()`：图片（image_url/image/input_image）、音频
  （input_audio）、文件（file）等非文本 part 抛 `V5UnsupportedContentError`，`v5Send`
  回 400 `unsupported_content`（`x-cpa-local`），零出网、不静默降级。
- `response-cache.mjs`：cache key 增加 `channel=v5|legacy`，`agent_v5` 开关切换后
  v3/v5 缓存不互串。
- 采样参数核实：真机探针确认 v5 网关接受但忽略 temperature/top_p/max_tokens/stop/
  presence_penalty/frequency_penalty/seed/n（证据：`options.max_tokens=8` 仍回 68
  completion tokens、`options.stop=["3"]` 仍输出完整 1–20、全字段一起发输出逐字相同）；
  v5 不下发，旧 v3 通道仍按白名单下发（见 `payload.mjs` 与 `trae-chat.test.mjs`）。
- abort 早于 `context_config`：`res.body.tee()` 旁路 watcher 只监听 context_config，
  abort 后继续等到 context_id（最多 5 s）再调 `/api/agent/v5/stop`；流里始终没有
  context_id 则断开上游且不误发 stop。
