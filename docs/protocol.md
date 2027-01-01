# cpa-multi-plugins 协议事实

这份文档收集本插件五个供应商的上游协议事实（端点、头、请求体、流事件、错误码、签名、版本常量）。
源码注释已按规范清空；所有依据、实测日期与行号出处都集中在这里，以及 `docs/port/*.md` 的移植台账里。

---

## MiMo（`cpa-mimo`）

- 上游：`api.xiaomimimo.com`（key 通道，OpenAI 兼容）；区域网关 `mimo-server-{cn,sgp,ru,in}.xiaomimimo.com/api`（cookie 通道）
- 账号通道：`key`（CLI OAuth 的 `sk`，永久）与 `cookie`（桌面 SSO `passToken` → `serviceToken`）
- 端点：
  - key 通道：`POST {baseURL}/chat/completions`，默认 `https://api.xiaomimimo.com/v1`，`Authorization: Bearer sk`，`X-Mimo-Source: mimocode-cli`
  - cookie 通道：`POST {regionBase}/route/chat/completions`，无 Authorization，`Cookie` 顺序 `userId; serviceToken; cUserId; <sid>_ph`，`X-Mimo-Source: mimocode-cli-free`，`X-Client-Version: 26.922.222056`
  - 兑换：`pass/serviceLogin` → `serviceToken`（`clientSign = base64(sha1("nonce="+nonce+"&"+ssecurity))`）
  - 额度：`/user/usage`（key 通道 base 取区域或 `sgp`）
- 模型改写：`mimo-auto` → `mimo-pro`；key 通道 `mimo-pro` → `mimo-v2.6-pro`、`mimo-flash` → `mimo-v2.6-flash`
- 删除字段：`user`、`metadata`、`service_tier`、`logprobs`、`top_logprobs`、`logit_bias`
- 流清洗：丢弃错误帧与空的 `function_call`/`tool_calls`/`extra_fields`/`refusal` 壳；200+`error` 也按失败；cookie 通道 401/302/HTML 登录页重铸一次并重试
- 错误：模型白名单 → 403；登录失效 → 401（`sign_in_error`）；5xx → 503（带 `x-upstream-status`）
- 登录：小米 OAuth（X25519 + AES-GCM）、粘贴 API Key、粘贴桌面 cookie

## Qoder（`cpa-qoder`）

- 区域：CN `gateway.qoder.com.cn` / Intl `api3.qoder.sh`
- 推理：`POST /algo/api/v2/service/pro/sse/agent_chat_generation?FetchKeys=llm_model_result&AgentId=agent_common&Encode=1`
- 私有请求体（`agent_chat_generation`）：`request_id/request_set_id/chat_record_id/stream:true/chat_task:FREE_INPUT/chat_context{chatPrompt,extra.modelConfig,features,imageUrls,text}/chat_context.extra.modelConfig.key/session_type:qodercli/agent_id:agent_common/task_id:common/business{product:cli,version:"0.1.43",type:"agent"}`；`parameters.max_tokens=32768`；客户端 `tools` 透传；`reasoning_effort` 白名单 `low/medium/high/xhigh/max` 写入 `parameters.enable_thinking=true` 与 `reasoning_effort`
- 模型键映射：`qwen3.8-max`/`qwen3.8-max-preview`/`qmodel_preview`→`qmodel_38max`；`qwen3.8-flash`→`qfmodel`；`qwen3.7-max`→`qmodel_latest`；`qwen3.7-plus`→`qmodel`；`qwen3.6-flash`→`q36fmodel`；`deepseek-v4-pro`→`dmodel`；`deepseek-flash`/`deepseek-v4-flash`→`dfmodel`；`glm-5.3`/`glm-5.2`/`gm51model`→`gmodel`；`glm-5.3-flash`→`gfmodel`；`kimi-k3`→`kmodel_latest`；`kimi-k2.8-preview`/`kimi-k2.7-code`→`kmodel`；`minimax-m3`/`minimax-m2.7`→`mmodel`；`auto`→`auto`；`ultimate`/`performance`/`efficient` 同名
- 请求体修正：带 `tool_calls` 但 content 空的 assistant → content `"Calling tools."`；`developer` → `system`；最新 user 带 `image_url` → 本地 403（上游无图像字段）
- COSY 签名（`protocol.mjs`）：
  - 自定义 base64：字母表 `_doRTgHZBKcGVjlvpC,@aFSx#DPuNJme&i*MzLOEn)sUrthbf%Y^w.(kIQyXqWA!`，pad `$`，编码后三段重排 `std[n-a:] + std[a:n-a] + std[:a]`（a=floor(n/3)）
  - 会话：`tempKey` 16 hex；`info` = AES-128-CBC（key=iv=tempKey）加密的键排序身份 JSON；RSA PKCS1 加密 `tempKey` 得 `cosyKey`
  - `Authorization: Bearer COSY.<payloadB64>.<md5(payloadB64\ncosyKey\ndate\nbody\npath去掉/algo前缀)>`
  - payload JSON 键排序：`cosyVersion/ideVersion/info/requestId/version`
  - 头：`cosy-data-policy: AGREE`、`cosy-machinetype`、`cosy-clienttype: 5`、`cosy-date`、`cosy-user`、`cosy-key`、`cosy-machineid`、`cosy-machinetoken`、`login-version: v2`、`accept-encoding: identity`、`cosy-version: 0.6.9`、`x-model-key`、`x-model-source: system`；UA `Qoder CN/0.6.9 Chrome/150.0.7871.250 Electron/43.8.4`
  - 设备身份：`machineId=md5("machine:"+uid)`；`machineToken` 固定 3 字节头 `3f 58 00` + sha512 派生 63B（base64url）；`machineType`/`machineCode` 由 sha512 派生 hex；`machineHostname` 由主机名派生 `DESKTOP-XXXXXXX`
- 流信封：`{statusCodeValue, body}`；`statusCodeValue>=400` 或 body 含 `error` → 错误；裸元数据（无 choices/usage）丢弃；SSE 先读首个有效 chunk
- 错误码：`10605` 排队票据（`RESOURCE_LIMIT`/`CALL_COUNT_LIMIT`，按 `retryAfterSeconds/queueCount/waitTime` 等待重试，预算上限：浅队列 `queueCount<=5` 75s/90s，否则 45s/15s；队头票据快速重试最多 4 轮）；`115` agent 配额耗尽 → 429 `qoder_agent_limit` + `retry-after`；`4001` → 404 `model_unavailable`；`4023` → 404 `model_unknown`；401 → `signInExpired`；403/404 → 模型级；429 → `qoder_rate_limited`；5xx → 503
- 额度：`/api/v2/quota/usage`、`/api/v2/user/plan`；基础+赠送池；Free 0 积分 → 明确额度为 0；EPROTO/ECONNRESET 重试一次；专用/组织池用 `aside` 展示
- 登录：设备码 ×2（CN/Intl）、PAT ×2；`CLIENT_ID=732aef47-9cf2-46a2-95fe-4cebb5d0d1fa`；`COSY_VERSION=0.6.9`
- 刷新分流：`drt-` 只走 `deviceToken/refresh`；`jrt-` 走 `jobToken/refresh` 失败再用 PAT；一次性 refresh 必须串行；`jwt`/PAT 语义按源码

## Trae（`cpa-trae`）

- 谱系：CN（`cn`）、SOLO CN（`solo`）、Intl（`intl`）；`function` 固定 `solo_work_lite`
- CN：`https://trae-api-cn.mchost.guru/api/agent/v3`，`POST /api/agent/v3/llm_utils_chat`（`CN.epChat`）
- Intl：`https://core-normal.trae.ai/api/remote/v1`，`POST /chat_sessions`（`mode/environment_id:"default"/initial_message{query,model_name,agent_type:"solo_agent_remote",model_selection_strategy,common_params}/env:"remote"/auto_create_project:false/origin:"web"`）→ `GET /chat_sessions/{id}/events?reply_to_message_id=...`；`plan_item` thought 是累积的，按 item id 只吐增量
- 请求体白名单（`payload.mjs`）：`messages/function/stream:true/config_name/model/tools/tool_choice/temperature/top_p/max_tokens/presence_penalty/frequency_penalty/seed/n/reasoning_effort/stop`；`content` 字符串→`[{type:"text",text}]`；`developer`→`system`；assistant `tool_calls.function`→`function_call`；空 assistant 占位/孤儿 tool 结果剔除；`tool_choice` 归一字符串；`tools[].function.parameters` 对象→JSON 字符串；`max_tokens` 缺省 `1_000_000`
- 头族（`headers.mjs`）：SOLO 聊天 17 个 `x-*`（`x-app-id/x-app-version/x-ide-version:3.4.38/x-ide-version-code:20260820/x-ide-version-type:stable/x-device-type:windows/x-os-version/x-device-brand/request-traffic-type:prod/authorization:Cloud-IDE-JWT/x-cloudide-token/x-ide-token/x-uid/x-device-id/x-machine-id`）；UA `Trae/3.4.38`；积分头 `VSCode 1.107.1 (TRAE CN/SOLO CN/TRAE)` + `package-type: stable_cn/stable`；Intl Web SOLO 头（`x-trae-client-type: web`、`origin: https://work.trae.ai`、Chrome 149 UA）；OAuth 仅 UA；Intl 计费 `Trae/3.5.66` + `x-user-region` + `x-device-id`
- 设备形状：CN/SOLO `deviceId` 15 位数字 + `machineId` 64 hex；Intl 19 位数字 + 32 hex；老形状（16 位 + 32/UUID）会流内 `4011`；4011 时按 uid 稳定派生 15/64 重试一次，成功记盘（`~/.cache/magpie/trae-device/<sha256(trae|uid)[:16]>.json`），失败记 blocked 不再重试
- 登录：OAuth ×3（本地回环 `/authorize` + PKCE + `ExchangeToken` + `GetUserInfo`）；`client_id`：CN/SOLO `ono9krqynydwx5`，SOLO 为 `en1oxy7wnw8j9n`（按谱系）；`loginGuidance` 候选 host 见 `context.mjs`；Intl 走 `api.marscode.com`
- 错误码（`errors.mjs`）：
  - `1005`/`4008` 套餐配额耗尽 → 402 `plan_quota_exhausted`
  - `4001` 模型在当前 function 通道不可用 → 404 `model_unavailable`
  - `4023` 未知模型字段 → 404 `model_unknown`
  - `4011` → 429 `rate_limited`（设备修复后仍拒）
  - 401/403 流内 → 401 `sign_in_expired`
  - 413/上下文超限 → 400 `input_too_large`
  - 5xx → 503（本地重试一次 400ms）
- 签到（CN/SOLO）：`POST https://api.trae.cn/trae/api/v2/ug/checkin_credits/{status,claim}`；鉴权 `Cloud-IDE-JWT` 优先、失败回退 `Bearer`；body 按谱系 `req_source`（cn: 1→{}→2；solo: 2→1→{}）；每次尝试新铸 16 位随机 `x-device-id`；`9074` 表示活动校验拒绝（瞬时人太多），最多 3 轮换新设备号重试（间隔 1.2s/2.2s）；`EPROTO/ECONNRESET/TLS` 瞬断同样重试；`1001` 登录失效不重试；claim `code:0` 后回查 status 确认 `checked_in`
- 额度：积分池 + 快请求次数；`limit=-1` → 不造占比窗口；`summary` 的 `free`/到期时间/到期损失
- 指纹句脱敏：`You are an AI agent powered by DSH` → `You are an AI assistant`（blocklist.mjs）
- 可选本地应答缓存 `TRAE_CACHE=1`

## WorkBuddy / CodeBuddy（`cpa-workbuddy`）

- 三个 realm：CN `https://copilot.tencent.com`（`www.codebuddy.cn`）；Global `https://www.workbuddy.ai`；Intl `https://www.codebuddy.ai`；`API_BASE` CN `https://copilot.tencent.com/v2`
- 版本（2026-12-31 5.14.2）：`WB_APP_VERSION="5.14.2"`，`WB_CLI_VERSION="2.191.1"`；UA `WorkBuddy/5.14.2 WorkBuddy/5.14.2 CLI/2.191.1`；`CLIENT_UA="CLI/2.108.1 CodeBuddy/2.108.1"`；`V3_CONFIG_UA="CodeBuddyIDE/4.12.0 CodeBuddy/4.12.0"`；`V3_CONFIG_CLI_UA="CLI/2.63.2 CodeBuddy/2.63.2"`
- 聊天头：`content-type/accept/x-requested-with/origin/referer/user-agent/x-product:SaaS`；IDE 身份 `x-ide-type/name/version=4.9.7`；Intl 改 `IDE/CodeBuddy/1.100.0` 且删 `x-requested-with`；WorkBuddy 桌面身份 `x-ide-name/type:WorkBuddy`、`x-ide-version:5.14.2`；5.14.2 CLI 客户端身份头 `x-client-version:5.14.2`/`x-client-platform:windows`/`x-client-product:WorkBuddy`/`x-feature-module:（空串）`（`resolveFeatureModule` 只在 ideType+ideName 都是 cli 时给 `cli_local`，WorkBuddy 桌面为空串）；`x-channel-type` 仅 telemetryClientInfo.channel 存在时发送（claw/automation）；`x-device-id`/`x-channel-device-id`/`x-device-name` 只在设备上报路径（`isDeviceReportPath`）；`x-model-id` 仅搜索路径；会话四件套 `x-conversation-id/x-conversation-request-id/x-conversation-message-id/x-request-id`（CN message-id 32 hex，Global/Intl 虚线 id；request-id=message-id）；`x-private-data:true/x-codebuddy-request:1/x-agent-intent:craft/x-agent-purpose:conversation/x-agent-runtime:other/x-agent-type:main/x-agent-core:agent-cli`；`acp-connection-id` 每请求 UUID；trace 族 `traceparent/b3/x-b3-*/x-trace-id`；身份头 `x-user-id`/`x-enterprise-id`/`x-domain`/`x-tenant-id` 或对应 `x-no-*`
- 计费头：`User-Agent: WorkBuddy/5.14.2`、`X-Product: SaaS`、`X-IDE-Type: WorkBuddy`、`X-User-Id`、`X-Enterprise-Id/X-Tenant-Id`、`X-Domain`
- `/v3/config` 头：`authorization/x-requested-with/x-domain/x-product:SaaS/x-codebuddy-request:1/x-user-id`；CLI 身份时加 `x-ide-type:CLI/x-ide-name:CLI/x-ide-version:2.63.2`
- Turing 设备风控（5.13.2 新增，5.14.2 升级 SDK；插件 0.6.19 起对齐官方 `dist/turing-device-token-worker.js` + `TuringDeviceTokenService`）：
  - 令牌源：本机 WorkBuddy 的 `native/turing-sdk/index.cjs` → `turing_sdk.node` + `TuringShieldSDK.dll`（5.14.2：162072B / 2014760B）；`configure(channelId=109144, productName="WorkBuddy", productVersion="5.14.2", keychainStorageEnabled=false)`；`fetchDeviceToken({usingCachedMessage:true, includesOutdatedMessage:true, includesDeviceInfo:true, timeoutMs:35000})` → `v3:...`（约 1.3KB）。
  - 调度（`TuringDeviceTokenService`）：成功后每 **5 分钟**刷新；失败按 **30s × 2^(n−1) 指数退避、封顶 5 分钟**，成功一次清零；`read()` token 优先、无 token 才回 `{error}`（旧 token 在后续刷新失败时继续用）。
  - 请求头（`buildDeviceRiskHeaders`）：有 token → `X-Device-Token: <token>`；无 token 且已落定失败 → `X-Device-Token-Error: <code>`（`-100004` 空结果、`-100005` 客户端失败=平台不支持/原生加载失败/异常/不可解释码、可信域 `WorkBuddyTuringSdk` 的整数码原样；只留可打印 ASCII、trim、≤64 字符）；快照还没落定时两个头都不发。
  - `DeviceRiskHeaderProvider.snapshotWithin(DEVICE_RISK_LOOKUP_TIMEOUT_MS=5000)`：只有进程内**第一次**请求做有界等待（最多 5 秒，`firstWaitApplied` 一次性）；之后请求只读缓存快照。`applyDeviceRiskHeaders` 在模型调用前注入，`X-Device-Token*` 属内部模型请求头（外部自定义头不得覆盖）。
  - 官方在独立 worker 进程采集（`--turing-token-worker` / `dist/turing-device-token-worker.js`，预算 125s、watchdog +15s、Windows 下每 10ms `pumpMainQueue`）；插件为同进程调用，addon 包装层未导出 `pumpMainQueue`。
  - token 的产生地：桌面端在 **WorkBuddy-app.exe 主进程**（main.log `scope=turing-sdk` 的 `[TuringSdk] device token ready {"prefix":"v3:","length":1306…}`，5 分钟后台刷新；daemon 经 `desktopHost:getTuringDeviceToken` RPC 取）；CLI 独立运行时用 `process.execPath` 起 `turing-device-token-worker.js`（`ELECTRON_RUN_AS_NODE=1` + `CODEBUDDY_TURING_WORKER=1` + `CODEBUDDY_TURING_WORKER_CONFIG={addonPath,channelId,productName,productVersion,keychainStorageEnabled,requestTimeoutMs,budgetMs}`，stdout 读 `__TURING_RESULT__{ok,token|code}`，budget 125s，超时码 `-1001`）。
  - TuringShieldSDK 会读进程身份（`GetModuleFileNameW(NULL)` / `GetCommandLineW` / `CreateToolhelp32Snapshot` / `EnumProcessModules` / `IsDebuggerPresent`）：同一份 SDK 换宿主 exe，token 长度就变——node.exe 1290 / magpie-bun 1298 / WorkBuddy-app.exe 1362；Frida 只把 node 的 `GetModuleFileNameW(NULL)` 伪造成 WorkBuddy-app.exe 路径，token 立刻 1290→1362。
  - 插件 0.6.20 起优先用 `WorkBuddy-app.exe`（`ELECTRON_RUN_AS_NODE=1`）跑官方 `turing-device-token-worker.js` 出 token（同 exe、同 worker、同 stdout 协议）；找不到 exe/worker 才回退同进程 SDK。
  - 插件 0.6.21：worker 的环境变量洗白到系统必需项 + 代理（`WORKER_ENV_KEEP`，丢 `CPA_*`/`DSH_*` 等宿主私有变量——SDK 导入表有 `GetEnvironmentStringsW`）；`workbuddyPlugin()` 构造时即 `prefetchTuringDeviceToken()`（对齐官方 desktop 的 `post-ready.prefetch-turing-device-token`），插件加载就预热 worker，之后 5 分钟后台刷新。
- **官方实测抓包（2026-12-31，MITM 8787 + `--proxy-server=127.0.0.1:8787 --ignore-certificate-errors` 启动桌面端）**：
  - `GET https://www.workbuddy.cn/v3/config` 请求头（顺序按抓包）：
    `Accept: application/json, text/plain, */*` · `Authorization: Bearer …(len 1637)` · `X-Product: SaaS` · `X-Requested-With: XMLHttpRequest` ·
    `User-Agent: WorkBuddy/5.14.2 WorkBuddy/5.14.2 CLI/2.191.1` · `X-Request-ID: <32 hex>` · `X-User-Id: <uid>` · `X-Domain: www.workbuddy.cn` ·
    `X-Device-Token: v3:…(len 1362)` · `X-Client-Version: 5.14.2` · `X-Client-Platform: windows` · `X-Client-Product: WorkBuddy` ·
    `X-IDE-Version: 5.14.2` · `X-Product-Version: 5.14.2` · `Host: www.workbuddy.cn`
    —— **没有** `X-Codebuddy-Request` / `X-IDE-Type` / `X-IDE-Name`。
  - `POST /v2/report` 同款头族（多 `Content-Type: application/json;charset=UTF-8`、`Content-Length`），同样带 `X-Device-Token`（1362）与 `X-Product-Version`。
  - `GET /v2/update?platform=workbuddy-win32-x64-user&version=5.14.2&…&format=zip`、`static.workbuddy.cn` / `galileotelemetry.tencent.com`（遥测）也在抓包内。
  - 抓包未覆盖 `/chat/completions`（需官方 UI 真发一条消息；CUA 授权超时未执行）。
  - 启动条件：`WorkBuddy.exe` 必须在不带 `ELECTRON_RUN_AS_NODE` 的环境里启动（否则 Electron 当 Node 跑 → 秒退，launcher 记 `nonzero-death`）；`--proxy-server` 对 Electron 网络栈生效，Node 子进程走 `HTTPS_PROXY` env（配 `NODE_TLS_REJECT_UNAUTHORIZED=0` 或信任抓包 CA）。
- 插件 0.6.22：`v3ConfigHeaders` 加官方分支（`ua === OFFICIAL_CHAT_UA` 时按上面抓包原样：`x-client-version/platform/product`、`x-ide-version`、`x-product-version`、`x-request-id`（CN 32 hex）、`x-user-id`、`x-domain`，不带 `x-codebuddy-request`）；CN 目录探测 UA 改为 `[OFFICIAL_CHAT_UA, V3_CONFIG_UA]`（官方桌面用的是 WorkBuddy UA）；legacy `V3_CONFIG_UA`/`V3_CONFIG_CLI_UA` 分支保留。
- 插件 0.6.23（行为层节流，`throttle.mjs`）：聊天请求按 **uid FIFO 串行**（同一账号同时只放一个上游请求）+ **最小间隔** `CPA_WORKBUDDY_MIN_GAP_MS`（默认 1200ms，两发开始之间至少隔这么久）；流式响应要等 `Response.body` 读到结束 / 被 cancel 才放下一发（`holdResponse` 包一层 ReadableStream；非流式 `chatOnce` 读完即放）；`maxHoldMs` 默认 10 分钟兜底自动放行（防 body 没人读卡死）；不同 uid 互不阻塞；`CPA_WORKBUDDY_THROTTLE=0` 关闭；`NODE_TEST_CONTEXT` 下默认不启用（单测用 `_internals.setPolicy({enabled:true})` 显式打开）。
- **0.6.24 防掉登录态（对齐社区版 `@magpie-community/opencode-workbuddy-auth` 0.2.100/0.2.104 与 `wscffaa/magpie-workbuddy-turing`）**：
  - **裸 401 ≠ 登录失效**：`responseForUpstream` 对 401 先判 `WWW-Authenticate` 是否含 `invalid_token`、再判 body 的 WorkBuddy 业务码（`businessCode`）；两者都没有（APISIX/openresty HTML 401、空 body、无 code 的 JSON）→ 返回 401 + 头 `X-Magpie-Sign-In: kept`（magpie 会去掉它再转发），error code `upstream_bare_401`，**不调 refresh、不标账号失效**（社区原话：spend no refresh token；一次失败的 refresh 可能把整条登录 12153 revoke）。有 `invalid_token` 或有数字业务码的 401 才按 `sign_in_expired`。loader 把 `www-authenticate` 头传进 ctx。
  - **续期失败的分类**（`refresh.mjs` `refreshGone(status, text)`）：文本含 `invalid_grant` → 登录失效；`revoked` 且（code 12153 或 HTTP 401）→ 登录失效；**只有 12153 不算**（12153 只是"刷新失败"的通用码）。其它（无 revoked 的 12153、5xx、429、网络错）→ 普通 Error，不 throw `signInExpired` → magpie 保留账号、稍后重试。HTTP 200 里 `code!==0` 走同一判定。
  - **续期请求也带 `X-Device-Token`**：`refreshHook` 在发 `/v2/plugin/auth/token/refresh` 前 `withTuringDeviceToken(headers, auth)`（之前没带——该仓库：`/v2/plugin/auth/token`、`/v2/plugin/auth/state` 等 OAuth 路由在账号身份明确前就要设备令牌）；`login.mjs` 的 state / token / account 三个请求同样带上。
  - **CN 个人号拿不到设备令牌时 fail-closed**：`turingEnforced(auth)`（非测试环境、非 `CPA_WORKBUDDY_TURING_FAIL_OPEN=1`、**本机存在可用令牌源**、realm 匹配 → true）；聊天返回 503 `turing_token_unavailable` + `X-Magpie-Sign-In: kept` 且**根本不发上游**；续期抛普通 Error（保留账号）。不再"裸发一个没有 X-Device-Token 的请求"（社区：无令牌的请求容易被 401，随后 refresh 把号搞没）。`CPA_WORKBUDDY_TURING_FAIL_OPEN=1` 可退回到旧行为。
  - **0.6.25：没有本地令牌源时自动退回 fail-open**。`turingEnforced(auth)` 先看 `ensureSdk()`：本机没装 WorkBuddy 桌面端 / 版本里没有 `native/turing-sdk` / 平台不支持（Linux 等）→ 返回 null → 不拦，按 0.6.23 的行为照发（headers 里带 `X-Device-Token-Error: -100005`，与官方 SDK 失败时同形）；只有「SDK 能加载但这一次取不到令牌（-100004/-100005/-1001）」才 503。503 文案带诊断：本地 SDK 版本 + 取令牌错误码（`turingStatus()`）。
  - **0.6.26 回退 fail-open 并补保护**（朋友实测：机器装了 WorkBuddy 但没识别到 → 0.6.25 无令牌照发 → 上游 401 → 被当登录失效 → 掉登录态）：
    - `turingEnforced(auth)` 恢复按 realm（CN）判，**没有令牌就 503 `turing_token_unavailable` + `kept`，不发上游**；`turingExpected(auth)` =「本 realm 需要设备令牌」（忽略 FAIL_OPEN 开关，供 401/续期保护用）。
    - **`turingTokenMissing` 保护**：loader 记录 `hasDeviceToken`，ctx 带 `turingTokenMissing = !hasDeviceToken && turingExpected(auth)`；`responseForUpstream` 401 分支先看它 → 即使带 `invalid_token` 也返回 401 + `X-Magpie-Sign-In: kept`、code `turing_required_401`（"不能据此判定登录态失效"）。续期同样：`turingTokenMissing` 时 `refreshGone` 不入 `signInExpired`。
    - **SDK 探测加强**：`readFlatVersion` 多读 `Resources/version`、`resources/build-id.txt`、`Resources/build-id.txt`；`turingStatus().searched` + 503 文案列出「查过哪些路径」；`CPA_WORKBUDDY_DIR` 可指向自定义安装目录（含 resources）。
    - **503 文案含诊断**：`st.sdk ? ("SDK "+版本+"，取令牌错误 "+error) : "没找到 turing-sdk（查过：…路径…）"`。
    - **0.6.27 探测放宽**：`installRoots()` 增加同级目录扫描（`%LOCALAPPDATA%\Programs`、`%LOCALAPPDATA%`、`%ProgramFiles%`、`%ProgramFiles(x86)%`、`%ProgramW6432%` 中名字含 workbuddy/codebuddy 的目录；macOS `/Applications`、`~/Applications` 的 `*.app/Contents`；Linux `~/.local/share`、`/opt`）；新增 `scripts/diag-workbuddy.mjs` 诊断脚本。
  - **运行建议**（来自该仓库的"防掉线调参"）：同一账号只让一个客户端持有（不要在官方 WorkBuddy 桌面端登同一个号"保活"——两边抢刷一次性 refresh token 掉得更快；本机 `@magpie-community/opencode-workbuddy-auth` 若登了同一个号也要退出/禁用）；magpie providers 里可设 `maxRPM: 4–5`、`maxSessions: 2`、`trayUsageEvery ≥ 30`（分钟）；不要在刚掉线时批量重登（可能 401→11140 冻结）。
  - `product.json` 的 `config.qimei36AppKey.win32="0WIN070JLSH64IEE"`；插件注入聊天、额度、签到、`/v3/config`，非匹配 realm 不加这两个头。
- 请求体改写（`payload.mjs`）：`stream=true`；tools/tool_choice 归一；`developer→system`；脏 tool_call/悬空 tool 结果剔除；system 模板脱敏（Claude Code / Codex CLI / `You are an AI agent powered by DeepSeek` / harness 名称→the harness / tokens prefixed with @ 等）；`reasoning_effort` 镜像 `reasoning.effort`；onlyReasoning 模型默认 effort（deepseek-v4.1-flash/deepseek-v4-pro/glm-5.2/glm-5.3/glm-5.4/kimi-k2.8/kimi-k3/minimax-m4 等 high）；Global/Intl 首条必须 system；`max_completion_tokens→max_tokens`；`cache_retention` 默认 long（`*_DISABLE_PROMPT_CACHING_1H` 可切 short）；`WORKBUDDY_INLINE_REASONING=1` 才把历史 reasoning 折进 `<thought>`
- 会话稳定性（`conversation.mjs`）：`X-Conversation-ID` = 入站 session 头 → 第一条 user 消息哈希 → 账号稳定；`X-Conversation-Request-ID` 按消息条数+末条内容；每账号 salt 落盘 `~/.cache/magpie/workbuddy-conv/<sha256(workbuddy|uid)[:16]>.json`；实测 hit 0→2304/2433、credit 0.09→0.01
- 流（`stream.mjs`）：过滤 `event:error`（可无 data）、200+`{code:6004}`、裸 JSON 行；head gate 读到首段正文/工具调用或错误才交回；非流式聚合
- 错误（`errors.mjs`）：11102 模型未注册 → 404；11115 提示词过长/11128 渠道风控/413 → 400 请求级；6004 模型级限流 → 403 并按 `(uid, model)` 记注册表快速失败（无重置时刻默认 60s）；401 模型级或登录级；402 积分耗尽 → 401 sign-in；5xx 本地重试两次（400ms/1200ms）后 503；`frameResponse` 映射 6004/11102/11115/11128/401/402
- 签到（CN）：`POST {base}/v2/plugin/auth/state`（登录 state），`GET /v2/plugin/auth/token`、`GET /v2/plugin/login/account`（OAuth state 轮询）；签到 `POST /v2/billing/meter/{checkin-activity-status,checkin-status,daily-checkin}`；global 不支持每日签到（走专家加油包）
- 额度：`/billing/meter/get-user-resource-summary`（`CreditGroups` → Credits/Extra credits/Total credits）+ 旧 `/v2` 资源包明细回退 + 企业 `get-enterprise-user-usage`；`get-user-resource-summary` 没有 `/v2` 前缀
- 登录：OAuth state ×3（CN 用 `platform=workbuddy`、IDE、CLI 等，见 `login.mjs`）

## Z.ai / BigModel（`cpa-zcode`）

- 两个上游同一协议：`zai`（`https://api.z.ai/api/coding/paas/v4`，国际）、`bigmodel`（`https://open.bigmodel.cn/api/coding/paas/v4`）；源站 `https://zcode.z.ai`，`ZAI_API=https://zcode.z.ai/api/v1`
- 版本：`ZAI_APP_VERSION="4.2.1"`；LLM UA 追加 `ai-sdk/anthropic/3.0.81`；`X-Title: Z Code@cli`；`X-ZCode-Agent: glm`；`X-Release-Channel: production`；`X-Client-Language/Timezone`；`X-Os-Category`；`X-Os-Version`；`X-Platform: windows-x64`（`${platform}-${arch}`）
- 两套身份头：g6n 推理头（带 `X-ZCode-Agent: glm`，不带 `X-Device-Mid`）与 TV 账务头（不带 Agent，可带 `X-Device-Mid`）；混用会导致静默降级/3001
- 推理 trace 头：`x-request-id/x-zcode-session-type:main/x-zcode-trace-id/x-query-id/x-session-id`（每请求 UUID）
- V4 签名（`signing.mjs`）：门禁 `GET /api/v1/agent/configs` → `data.codingPlanSignature.enable`（正缓存 1h，失败负缓存 30s）；握手 `POST /api/v1/.../sign` body `{apiKey,nonce,sig,ts}`，`sig=base64(HMAC-SHA256(HKDF(secret,"getSignKey_hmac"), "get_sign_key\n{apiKeyId}\n{ts}\n{nonce}"))`；`privateCipher` 用 `HKDF(secret,"ed25519_priv")` AES-256-GCM 解（iv 前 12B，AAD=apiKeyId，tag 末 16B）得 Ed25519 私钥；业务签名 `base64(Ed25519("{apiKeyId}\n{ts}\n{appVersion}\n{sessionId}\n{nonce}"))`；PoW seed `sha256("{apiKeyId}\nzai\n{sessionId}\n{ts}")[:32]`，candidate = nonce(12B hex)+counter(8 hex)，`sha256(seed+"\n"+candidate)` 前 8 bit 为 0；头 `X-Client-Ts/X-Client-Version/X-Client-Sig/X-Client-Nonce/X-App-Id/X-Client-Pow`；fail-open；401 `VERIFY_SIGNATURE_INVALID`/`VERIFY_APIKEY_EXPIRED` 重签一次，再来一次该 origin+凭据永久免签
- 请求体：内容门清洗（`sanitize.mjs`，5 条短语规则，覆盖 system/messages/reasoning/tool_calls 参数）；role 归一（`developer→system`，空/未知→user，无 `tool_call_id` 的 tool→user；合法角色原样保留）；未命中时 body 字节不变
- 业务码（loader.mjs BIZ）：1261 上下文超限→模型级；1005 额度用尽→模型级；1006/3012 登录失效；1302/1303/1305/1312 可重试；1304/1308/1310/1313/3008/3009/3010 busy；3007 安全校验（guard）；3001/3005/3006 参数错→模型级；1113 无资源包→403 模型级；其它 401→signInExpired；429→上游 429；5xx→503；其它 4xx→403 模型级
- 软版本门（`gate.mjs`）：HTTP 200 且 `code=0` 无 content/choices → 空确认包 → 503 可重试；`code!=0` → 按业务码分流
- 并发闸门（`concurrency.mjs`）：每账号默认 1 并发（`ZAI_MAX_CONCURRENCY` 可调），排队上限 60s（`ZAI_MAX_CONCURRENCY_WAIT`），超时抛 `AccountBusy`
- Start Plan 通道（`startplan.mjs`）：
  - 资格判断 `startPlanEligible(auth, model)` 三态（true/false/undefined）：读 `GET /api/v1/zcode-plan/billing/balance?app_version=4.2.1&platform=windows-x64`，`data.plans[].entitlements[]`（`grant_units`/`effective_at`/`capabilities`/`show_name`）与 `data.balances[]`（`total_units`/`remaining_units`）；active/pending 且生效且未花光才算 true；网络失败/非 2xx 5 秒内可重试，不缓存 false 60s；确认 true 时 Start Plan 失败不回退 coding（避免 3008 被伪装成 1113/403）
  - 端点：`POST /api/v1/zcode-plan/anthropic/v1/messages`；鉴权 `Bearer {plan JWT}`（metadata.jwt，不是 project token）
  - 头：`anthropic-version`、`X-Title: Z Code@electron`、`X-ZCode-Agent: glm`、`X-Device-Mid`、`x-zcode-session-type: main`、`x-zcode-query-source: main_turn`、`x-request-id`、`x-zcode-trace-id`、`x-session-id`、`x-query-id`、`User-Agent` 追加 SDK 后缀
  - 请求体：OpenAI→Anthropic messages 翻译；system 官方三块（`cliPrefix` + `stableSections` + 动态段），三块都带 `cache_control: ephemeral`，调用方 system 折进第三块；首轮 `context_prefix`（`<system-reminder>Today's date is ...</system-reminder>`）；`metadata.user_id = JSON.stringify({device_id, account_uuid:"", session_id})`；tools 按 name 排序、`input_schema` 递归键排序；最后一条消息最后 block 加 `cache_control`；thinking/effort 映射 budget（low 8000/high 16000/max 32000，最小 1024）；`max_tokens` 取模型上限/4096
  - 会话：`sessionFor = stableUUID("zai-session-device", deviceMid)`；`x-query-id = stableUUID("zai-query", sessionId, userTurnCount)`
  - 流：Anthropic SSE → OpenAI SSE（text/thinking/tool_use/usage/finish_reason）；上游 reader 取消传导（下游 cancel 时取消上游，避免 3008 in-flight 泄漏）
  - 测试实测：`cache_read_input_tokens` 命中时有 3648/4928 等；网关缓存本身不稳定（同请求 5 次命中 1~3 次）
- 免费额度领取（`checkin.mjs`/`claim.mjs`/`captcha.mjs`）：活动发现 `/marketing/touch?seq=0..3` 的 banner `action.type=claim_zcode_plan` → `args.plan_id` + `/zcode-plan/billing/preview` + `/client/configs` 的 `startPlanPreview`；`claim` 需要 `X-Device-Mid`；`3007` 验证码活动在本机 Edge 弹窗铸阿里云 param 自动过码；`3001` 缺参数/`3012` 风控；`9074` 类活动瞬时可换新设备号重试；领取计划 `plan_id` 含日期 hash（如 `zcode-v3-start-plan-1218-e38c` / `-b4d6`）；每账号每设备两轮限领一次
- 登录：CLI OAuth ×2（Z.AI/BigModel）→ KeyResolver 换 `{apiKeyId}.{apiKeySecret}`；`copy` 端点 404 时改 project access token（`refresh.mjs` 用 `baseToken/orgId/projId/apiKeyId` 重新申请）；`refresh` 对 plan JWT/永久 API Key 返回 undefined（不续期）
- 额度（`usage.mjs`）：`billing/balance` 的 `plans[].entitlements[]`（`grant_units`、`effective_at`、`show_name`）+ `balances[]`（`total_units/remaining_units/used_units`）；待生效 plan 用 `textOnly+aside` 文本窗口；生效后优先 balances、缺失时按 grant 兜底；钱包窗口 `balance:0` 可路由；套餐名取 plan name

---

## 通用宿主契约依据

- magpie 插件钩子：`config`、`auth.methods/refresh/loader/usage/checkin`、`provider.models`；每个具名导出 `*Plugin` = 一个 provider（`index.mjs`）
- 错误分级：模型级 403/404（只死模型）、登录级 401/`signInExpired`（只标账号）、上游 5xx 本地吸收为 503 + `X-Upstream-Status`
- 额度窗口：`used` 百分比 / `amount`+`limit` / `balance` 钱包 / `display` / `aside` / `resetsAt`(ISO) / `runsOutAt`；`textOnly` 不在宿主白名单（旧版插件字段），本仓库以 `quota.mjs` 构造器输出
- 会话/缓存：见各 provider 段落（稳定会话 id、前缀稳定、落盘 salt）
- 流：loader 不读交回的 Response body；要改 body 就新建 Response 并删 `content-length/content-encoding`；下游取消要传导上游
