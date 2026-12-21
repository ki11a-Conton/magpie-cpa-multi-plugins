# 功能：每日签到与免费额度领取（0.2.0 新增；0.2.1 同步 dj 的 zcode 0.3.1 修复）

这次应 dj 要求，把三个「宿主已做调度、插件只补协议」的功能接进 magpie 的 `auth.checkin` 钩子。
magpie **每天（北京时间）自动调一次**这个钩子（失败当天还会重试），卡片上的**「签到」按钮**调同一个——
所以「每天自动签到」和「手动点一下签到」由同一份实现天然覆盖。

| provider | 功能 | 说明 |
|---|---|---|
| `cpa-zcode` | **免费额度领取**（活动 / 周末 / Start Plan）+ **自动过验证码** | 扫三条通道找活动，逐个领取；命中 3007 时在本机 Edge 弹一个窗口自动铸阿里云 param |
| `cpa-workbuddy` | **每日签到**（CN） | 查状态 → 未签则签 → 返回 credit/streak；global 不支持（走专家加油包） |
| `cpa-trae` | **每日签到**（CN / SOLO） | 鉴权双方案 + req_source 按谱系探测；Intl 无此活动（inactive） |

---

## zcode：免费额度领取 + 自动过验证码

这是 dj 本机 `zcode-claim.ps1` / `zcode-mint-captcha.js` 的移植，机制全部来自他的实测记录
（`zcode-claim-notes.md`）。

### 活动发现（三条通道都扫）

| 通道 | 端点（Base = `https://zcode.z.ai/api/v1`） | 得到什么 |
|---|---|---|
| 营销位 | `GET /marketing/touch?seq=0..3` | banner 按钮 `action.type=claim_zcode_plan` → `args.plan_id` |
| 常规活动 | `GET /zcode-plan/billing/preview` | plan 列表 + `entitlements`（grant / unit / effective_at） |
| 基础 Start Plan | `GET /client/configs` | `startPlanPreview.planId` |

**版本门**：`X-ZCode-App-Version` 必须 ≥ **3.18.2**（`context.mjs` 已改）。3.14.0 / 3.16.3 时
营销位与 preview 恒空——这不是「没活动」，是服务端按版本号不给你看。

### 领取

`POST /zcode-plan/billing/claim`，body `{"plan_id":"..."}`，**最小头集**（Authorization、
Content-Type、X-Aliyun-Captcha-Verify-Param、[Region]、X-ZCode-App-Version、X-Platform、X-Device-Mid），
**不发** TV identity 那套（与 Go 的 claim.go 一致）。

业务码：`0` 成功 · `1001` 不存在/已结束 · `1003` 已领 · `1004` 不符合条件 · `1005` 今日额度用完 ·
`3007` 验证码 · `401` 登录失效。

### 3007：验证码在 plan 校验**之前**

不带 param 时，任何 plan_id（连不存在的）都回 `3007 captcha verify failed`——你根本问不出
「活动到底有没有」。命中 3007 时，插件自动在本机 Edge 里铸一个阿里云 verify param，带
`X-Aliyun-Captcha-Verify-Param` 头重试一次（只重试一次，param 是一次性的）。

### 自动过验证码：CDP 零依赖（**已在本机 Edge 实测**）

dj 的原脚本用 `playwright-core`，但插件要发给**别人**用，朋友机器上没有那个库。
所以这里用 **Chrome DevTools Protocol 直驱本机 Edge**（Node 内置 `WebSocket` + `child_process`，
**零 npm 依赖**）：

```
spawn msedge.exe --remote-debugging-port=<随机端口> --user-data-dir=<临时profile>
轮询 /json/version 就绪 → /json/list 拿 page target → new WebSocket(wsUrl)
Runtime.evaluate（注入阿里云 SDK + initAliyunCaptcha + popup 点按钮 + 等 success）
拿到 captchaVerifyParam → 关闭浏览器
```

**实测证据（2026-11-21，本机 Edge 157）**：

```
✓ 铸到 param：长度 280（一次性验证码参数，已省略）
  （base64 解码 = {"certifyId":"bBdcSKp7JB","sce...，与 dj 的 playwright 脚本拿到的形状一致）
耗时 4.2 秒
```

两条实测约束（dj 2026-11-19 记录，必须遵守）：
- **必须可见窗口**：headless 下阿里云 SDK 直接 `sdk-fail`（识别无头环境）。所以命中验证码活动时
  会弹一个 Edge 窗口，拿到 param 后立刻关闭（约 4 秒）。**无验证码活动不弹窗**。
- **每次新开浏览器进程**：同一页面连续 `initAliyunCaptcha` 到第 2 次就稳定 fail。

常量与 dj 的脚本一致：`SceneId=11xygtvd`、`prefix=no8xfe`、`region=cn`、popup 模式点 SDK 绑定按钮。

### 余额回退（额度延迟生效）

领取的额度**不是立刻生效**（`effective_at` 可能几十分钟后），生效前 `balances` 是空数组。
`usage.mjs` 在 `balances` 为空时回退到 `entitlements.grant_units` 求和，显示「待生效额度 +N（生效时间）」，
可用余额仍如实为 0——**不会把「刚领到」误判成「没领到」**。

---

## workbuddy：每日签到（CN）

端点（billing.go）：
- 查状态：`POST {base}/v2/billing/meter/checkin-activity-status`（主）/ `checkin-status`（备），两视图 OR 合并
- 签到：`POST {base}/v2/billing/meter/daily-checkin`

outcome 映射：
- **global（workbuddy.ai）** → `ineligible`（国际版不支持每日签到，走专家加油包）
- 活动未开启（`!active`）→ `inactive`
- 今天已签（`today_checked_in` 或签到日历含今天）→ `done` + `streak`
- 刚签成功 → `claimed` + `credit`（today_credit / daily_credit）+ `streak`
- 业务软失败（"already checked in"/"已签"/"今日"）→ `done`（不是失败）

## trae：每日签到（CN / SOLO）

端点（upstream/constants.go）：`POST https://api.trae.cn/trae/api/v2/ug/checkin_credits/status` 与 `/claim`。

两条与官方客户端交叉实证的契约：
- **鉴权双方案**：`Cloud-IDE-JWT` 优先，非 9074 失败回退 `Bearer` 一次。
- **body 的 req_source 按客户端谱系选序**（不是用户套餐）：
  - `cn`（TRAE 谱系）→ `{"req_source":1}` → `{}` → `{"req_source":2}`
  - `solo`（SOLO 谱系）→ `{"req_source":2}` → `{"req_source":1}` → `{}`

响应 `{enable, checked_in, did_checked_in, credits, extra_credits, code, message}`。
**到账总额 = credits + extra_credits**（基础 + 会员加码）。
`enable && !checked_in && !did_checked_in` 才可领；签到后**回查 status 确认** `checked_in`
（上游幂等陷阱：任何 device_id 的 claim 都返回 code=0，必须回查才算真签到）。

**Intl（trae.ai）**：Go 源的签到走 `api.trae.cn`（CN 平面），Intl 没有对应每日签到活动 → `inactive`，不编造。

---

## 测试

`tests/checkin.test.mjs`（20 条）+ 全量 `node --test` = **291 / 291 / 0**：
- zcode：活动发现三通道解析与去重、领取成功、3007 自动铸码重试（第二次带 captcha 头）、铸码失败不伪造成功、
  checkin 各 outcome、余额回退 grant_units、版本门 3.18.2
- workbuddy：global→ineligible、已签→done、活动未开→inactive、未签则签→claimed+credit+streak、
  业务软失败（已签）→done
- trae：intl→inactive、已签→done、未开启→inactive、未签则签+回查→claimed+credit、solo 首发 req_source=2

**唯一做了真实验证的是 CDP 铸码**（本机 Edge 拿到 280 字符 param，见上）。其余全部是 fake fetch /
注入假铸造器的离线测试——**真实账号的领取与签到仍未在真机上跑过**（本机没有这三个 provider 的账号）。---

## 0.2.1：同步 dj 的 zcode 0.3.1 修复（2026-11-21）

dj 在 `D:/Download games/cliproxyapi/zcode-patched-source`（zcode 0.3.1）里修了 GLM 400/1214
"Incorrect role information"，并把内容门清洗（sanitize_prompt.go，防 405+3012）带进了 executor。
三块全部移植：

### ① role 归一（roles.mjs ← executor.go normalizeOpenAIRoles）

GLM 只认 system/user/assistant/tool。两个真实来源会让它 400/1214：
- `developer`（OpenAI 对 system 的新别名，o1+/gpt-5 时代客户端会发）→ 改写成 `system`
- 孤儿 `tool`（没有 tool_call_id）→ 退化成 `user`
- 空/未知 role → `user`
- 合法角色的字面变体（`SYSTEM`/`TOOL`）在 ToLower 后命中合法分支，**原样保留**（与 Go switch 一致）

### ② 内容门清洗（sanitize.mjs ← sanitize_prompt.go）

dj 实测（2026-10-23）：start-plan 网关对含特征短语的 body 回 405 + biz 3012
"request has been blocked due to unusual activity"。五条规则（大小写/标点容错）覆盖
system + 每条 message 的 content/reasoning/tool_calls 参数——兄弟门读整个 body，
只洗 system 不够（短语藏在 assistant 回声里照样 400）。无触发短语的 body 逐字节不变。

注：dj 的五条规则里有两条（Claude Code CLI / main-branch-PR / DSH-GUI）替换值与原文相同
（自反规则，历史保留），真正改写文本的是 "You are an AI assistant" 与 Codex intro 两条。
本移植逐条照抄，不做"优化"——保留它们是 dj 的决定。

### ③ 重试路径的 body 一致性（loader 修复，移植时发现的真 bug）

401 VERIFY_* 重签/裸发的重试原来用的是 `init.body` 原始值：第一次清洗过的 body，
从第二次起又把触发短语带回线上。已改为重试统一用清洗后的 `prepared.body`
（`canResend` 判据同步换成 prepared.body 的形状）。

### 测试

tests/zcode-roles.test.mjs（11 条，逐条对齐 dj 的 zcode_role_normalize_test.go）+
tests/zcode-sanitize.test.mjs（4 条，含 loader 集成观察出站 body）。全量 306 / 306 / 0。
---

## 0.3.0：同步 dj 的 zcode 0.3.2 并发闸门（2026-11-21 晚）

dj 把 CPA zcode 插件改成**每账号并发上限**（concurrency.go + concurrency_test.go，六条行为锁）。
原因：ZCode 套餐端有并发的软上限（上游 3008-3010 家族），同一账号同时跑太多请求会被拒/掉速。

移植为 `src/providers/zcode/concurrency.mjs` + loader 接线，与 Go 版逐条对齐的行为：

- **计数按账号**（uid，退化到 access token 指纹），不是全局
- **超出的请求排队等待**（默认 60s），等不到返回 busy —— 宿主把它当瞬时失败换号重试，
  账号**不会**被记一次冷却（busy 错误故意不带状态码）
- **release 幂等**：流式路径与异常路径都可能调用，once 兜住
- **cap=0 不限流**（直通）
- **默认每号 1 并发**（dj 的意图：宿主会做跨账号故障转移，插件这层收紧到 1，
  打满了让宿主去换下一个号；Go 版默认 2，magpie 里宿主已经会换号所以更紧）

### 与 Go 版的差异（环境所致，不是协议差异）

| | Go（CPA） | JS（magpie） |
|---|---|---|
| 默认并发 | 2（宿主不换号，插件内排队扛） | **1**（宿主自己会换号） |
| 配置入口 | config.yaml 的 max_concurrency / max_concurrency_wait | 环境变量 ZCODE_MAX_CONCURRENCY / ZCODE_MAX_CONCURRENCY_WAIT（秒） |
| 等待实现 | buffered channel + timer | 计数器 + waiter 队列（语义等价） |
| 流式释放 | pump goroutine 接手（slotHandedOff 标记） | 返回 Response 时释放（magpie 流式语义：宿主拿流异步读，上游并发软限按「发起」计） |

### 测试

tests/zcode-concurrency.test.mjs（9 条，逐条对齐 dj 的 concurrency_test.go 六条行为锁 +
loader 集成 busy 断言 + 默认值断言）。全量 315 / 315 / 0。
---

## 0.4.0：同步 dj 的 zcode 0.4.0（软版本门 / 空确认包，2026-11-28）

官方 ZCode 桌面端 **4.0.0**（11-23 发布）之后，网关加了一道**软版本门**：对旧版号的请求
改回 `HTTP 200 + {"code":0,"msg":""}` —— 没有 content、没有 usage。dj 实测同一账号、同一文案：

| identity 版本 | 结果 |
|---|---|
| 3.17.2 | EMPTY-ACK（2/2） |
| 4.0.0 | 完整 message，content 正常（2/2） |

危害不在协议，在**语义**：HTTP 200 看起来是成功，宿主不会换号/重试，客户端只看到**空回答**。

### ① identity 版本 3.18.2 → 4.0.0（context.mjs）

这是两道软门共用的开关：活动可见性（≥3.18.2 才看得到领取活动）+ 空确认包（≥4.0.0 才给完整响应）。

### ② 空确认包守卫（gate.mjs，新增）

`classifyGateAck(response)` 判定 200 响应是不是网关的软门/拒绝包：

- **实时流放行**：`content-type: text/event-stream` 直接放过（SSE 不会长成确认包，
  也避免缓冲整条流）
- **有 choices 放行**：真正的 OpenAI 补全响应原样返回
- **有 code + 无 choices/content** → 识别：
  - `code != 0` → 网关明确拒绝，复用 errorResponse 按业务码分档（新增 1005 = 额度用尽 → 模型级 403）
  - `code == 0` 且无 content → **空确认包**，映射成 503 可重试（原 200 留在 `X-Upstream-Status`），
    报错文案直接告诉你「把 identity_version 升到官方当前版」
- 用 `response.clone()` 检查，**不消费原响应体**（不踩「读了流就只剩第一段」）

### ③ GLM-5.4 不在目录里（跟随 dj 的决定）

4.0.0 的权益只有 `model:glm-5.3-flash`，用 4.0.0 头直打上游 `glm-5.4` → `1005 exceed quota limit`；
且裸名 `glm-5.4` 在 CPA 里归属 workbuddy。挂进本目录只会多一条永远 1005 的死条目，还会抢裸名。
所以目录保持不含 glm-5.4（`context.mjs` 里写了后续开放的两个前提）。

dj 同时把 glm-5.4 加进了他的 effort 通道判定（`isGlmEffortModel`），但那个函数只服务
**anthropic 翻译路径**（start-plan），我们只做 coding-plan 的 OpenAI 兼容直通，所以不跟。

### 测试

`tests/zcode-gate.test.mjs`（12 条，对齐 dj 的 gate_ack_test.go）：版本号、空确认包识别、
三种业务码 reject、真补全放行、SSE 完全不动、clone 不吞 body、loader 端到端映射 503/403。
全量 327 / 327 / 0。
---

## 0.4.1：免费额度领取适配 4.0.0（按日期枚举探测，2026-11-28）

领取出问题的根因**不是** 4.0.0 改了接口，而是 dj 在 11-27 那期发现的一件更重要的事（notes §10.3）：

> **三条发现通道对活动全部静默。** `marketing/touch`、`billing/preview`、`client/configs`
> 在 3.17.2 / 3.18.2 / 3.19.1 / 4.0.0 **四个版本下都返回空**。活动只挂在客户端横幅上，
> 对「非客户端」的发现接口不暴露。

所以旧实现（只扫三条通道）在活动期必然报 `inactive`——**discovery 全空 ≠ 没有活动**。

### ① 按日期枚举探测（核心修法，`claim.mjs`）

```
zcode-v3-start-plan-MMdd
zcode-v3-start-plan-wk-MMdd      ← wk- 前缀时有时无，两种都必须试
```

三期实证（**不能照抄上一期**）：1119 期不带 wk-、1120 期带、1127 期不带。

- 顺序：今天 → 次日（活动可能后半夜才推）→ 前日（补领）→ 更远
- 日期按**北京时间**算（活动按北京日推，避免 UTC 跨日错位）
- 每个候选**现铸一个新码**（码是一次性的，notes §10.4）——所以铸造次数有硬上限
  （默认 4 次 ≈ 今天 ±1 天），可用 `ZCODE_CLAIM_PROBE_DAYS` / `ZCODE_CLAIM_MAX_MINTS` 调
- **决定性结果立刻停手**：成功 / 1003 已领 / **3012 风控** / 3002 频率 / 401

### ② 3012 的两种语义（别再混）

| 场景 | msg | 含义 | 动作 |
|---|---|---|---|
| 聊天接口 3012 | `This client is not supported…` | 客户端证明失败 | 补签名头 |
| **领取接口 3012** | `账号或者网络环境存在异常` | **账号风控** | **停手**，隔几小时/隔天 |

撞 3012 **必须停手**——每试一次都可能把冷却期拉长（magpie 经验：上限 6 小时且翻倍）。
现在 checkin 会返回 `failed` + 明确提示「请停手」，并且**不会**继续试下一个 plan_id（有测试锁死）。

### ③ 请求头对齐官方（`claimManualPlan` 实证）

官方发 claim **不带 `X-Device-Mid`**，只有：`Authorization` / `Content-Type` /
两个 `X-Aliyun-Captcha-*` / `X-ZCode-App-Version` / `X-Platform`。已去掉 Device-Mid。

`billing/preview` 也改成官方的形状：**只要 `Authorization`**，版本/平台走 query
（`?app_version=…&platform=…`）。

### ④ 验证码配置改为动态读取（`readCaptchaConfig`）

官方 `readValidatedRequestVerificationConfig` 要求 `region`/`prefix`/`sceneId` 三者
都是非空字符串，否则直接抛错。现在从 `GET /client/configs` 的 `configs.captcha` 读，
三者齐备才用；否则退回内置常量（`11xygtvd`/`no8xfe`/`cn`，与 dj 脚本一致）。
`mintCaptchaParam()` 也接受这三个值作为参数注入页面 SDK。

### 测试

- `tests/zcode-claim-probe.test.mjs`（14 条）：候选生成与排序、北京时间跨日、跨月边界、
  铸造上限、命中即停、3012 只领一次、动态配置读取与兜底、头不含 Device-Mid、错误码全表
- `tests/checkin.test.mjs` 三条改写/新增：发现全空→枚举、枚举命中→claimed、3012→failed 且停手
- 全量 **343 / 343 / 0**

### 真实验证

动态配置注入路径已在**本机 Edge 实测**：铸到 280 字符 param，耗时 4.1s，
base64 解码含 `{"certifyId":"…","sceneId":"11xygtvd",…}` —— 证明动态值真的进了阿里云 SDK。

**仍未验证的**：真实的按日期领取（需要真实账号的 plan JWT，本机没有）。
所以「哪个 MMdd 才是当期」只能等真机撞；代码保证的是**枚举顺序、停手规则、错误码映射**都对。
---

## 0.4.2：WorkBuddy 5.12.1 头族对齐 + 渠道模型表更新（2026-11-28）

官方桌面端 18:04 自更新 **5.12.1**（插件基线 5.11.3 / CLI 2.176.0）。dj 逆向新版
`versions\5.12.1\resources\app.asar`（175 MB）后确认：

> **头族完全没变**：`buildVlmGatewayHeaders` / `applyGatewayHeaders` / `applyTraceHeaders`
> 形状与 5.11.3 逐字节一致。**只有版本串漂移**：app 5.11.3→5.12.1，CLI 2.176.0→2.181.0，
> UA 形状 `WorkBuddy/{a} WorkBuddy/{a} CLI/{c}` 不变。

（mem.md 方法论印证：协议头族是稳定的，版本串是常漂的。旧版本号 = 更新通道已不再
分发的「陈旧客户端代次」，本身就是风控信号。）

### ① 版本串（context.mjs）

- `WB_APP_VERSION = "5.12.1"`、`WB_CLI_VERSION = "2.181.0"`（新增常量）
- `OFFICIAL_CHAT_UA = "WorkBuddy/5.12.1 WorkBuddy/5.12.1 CLI/2.181.0"`
- 登录端点的 `CLIENT_UA = "CLI/2.108.1 CodeBuddy/2.108.1"` **不随桌面版漂移**（main.go:90）
- `x-ide-version` 从写死的 5.5.6 升到 5.12.1（5.5.6 这个抓包代次已不在更新通道）

### ② 官方网关头族补全（headers.mjs chatHeaders）

旧移植缺 dj 0.9.61 就已有的头族（我们快照基线没有 identity_headers.go）：
`X-Private-Data: true` / `x-codebuddy-request: 1` / `X-Agent-Intent: craft` /
`X-Agent-Purpose: conversation` / `acp-connection-id`（v4 uuid）/ trace 家族
（`traceparent` + `b3` + `X-B3-*` 四件 + `X-Trace-ID`，tid=16B hex、span=8B、parent=8B）。
全部 blank-only：调用方已设的值保留。

### ③ 会话三兄弟换 randomUUID

`X-Conversation-*` 从 randomHex(16) 换成 **v4 uuid**（对齐 dj growthClientToken 的
randomUUID 语义 / 客户端 crypto.randomUUID()）。

### ④ 静态模型表反映 11-28 渠道变化

- **`auto` / `hy4-preview` 已下架**（上游 11102 service info not found，auto 现映射
  `hy4-preview-x`）——引导表移除，不再广告死条目
- **`glm-5.4` 进了 CN 目录**且实测可用（裸名归 workbuddy）——加入
- 登录后仍由 `/v3/config` 实时目录覆盖（现役全表含 fast-model / balanced-model 等 19 个）

### 测试

`tests/workbuddy-headers.test.mjs`（10 条）：版本常量、官方 UA 形状、网关头族齐全、
acp/trace 每请求新造且互相一致、blank-only 语义（intl 覆盖保留）、模型表渠道变化、
头值 header-safe。全量 **353 / 353 / 0**。

**未验证的**：真实聊天（本机无 CodeBuddy 账号）。头族按 dj 已真机回归的形状逐字节移植；
dj 侧 0.9.62 的 balanced/fast 非流式 + fast 流式已验证通过。
---

## 0.4.3：Trae CN 3.4.25 版本串对齐（2026-11-28）

官方客户端 11-24 构建自更新 **3.4.25**（product.json appVersion / 注册表 DisplayVersion /
buildVersion 2.3.108162 三处一致），插件基线还是 0.1.61 的旧抓包值。dj 逆向（插件 0.12.85）
的结论与 workbuddy 5.12.1 完全一致——**头族/协议零变化，只有版本串漂移**：

- `X-Ide-Version` 头的构造不在渲染层，真实请求由 `modules\ai-agent\harness.dll`
  （291 MB，Rust）发出；它的 "missing required header" 清单
  （`X-Requested-At / X-App-Version / X-App-Id / X-Request-Pin / X-IDE-Version-Code`）
  **不在插件的 chat 通路上——一个都不补**（补了反而偏离官方形状）
- 3.4.25 的 `traeVersionCode=20250325` 与插件用的 `20260820` 是**不同编码体系**，
  版本码继续保留 20260820（6/6 模型全通过的实测依据）
- Chrome 内核没变（142.0.7444.235）

### 改动（context.mjs）

- `CN.ideVersion`: `0.1.61` → **`3.4.25``（UA、x-ide-version、x-ide-version-code、
  OAuth 的 IDEVersion / ClientVersion 全部同源跟随）
- `CN.ideVersionCode`: **不动**（`20260820`）
- Intl 版本串独立（`Trae/3.5.66`），与 CN 互不影响

### 测试

`tests/trae-version.test.mjs`（7 条）：版本常量对齐、版本码保持、SOLO/ug/OAuth 头族
跟随、Intl 独立。`tests/trae-chat.test.mjs` 的写死断言改成引用常量（下次漂移不再改测试）。
全量 **360 / 360 / 0**。

**未验证的**：真实聊天（本机无 Trae 账号）。dj 侧 0.12.85 已真机回归：6/6 模型非流式 OK、
流式 OK、本地缓存工作正常（冷 7.7s → 热 9ms）。
---

## 0.4.4：按 magpie-plugin-creator skill 规范化（0 fail 0 warn，2026-11-28）

用 DSH 的 `magpie-plugin-creator` skill 全套门检查并修齐。**核心功能零改动**——只动了包元数据：

| 项 | 之前 | 之后 |
|---|---|---|
| 包名 | `magpie-cpa-multi-plugins`（裸名） | **`@cpa/cpa-multi-plugins`**（skill 硬规则：必须 @author/name，裸名发布后无法加 scope） |
| repository | 无（warn：卡片不好看、不能从 npm 装） | `git+https://github.com/cpa-plugins/cpa-multi-plugins.git` |
| registry 条目 | 自创形状（check-registry 2 fail） | **version:1 标准形状**，skill 的 `check-registry` 实测 ✓ "magpie reads it whole" |

### skill 全套门的实测结果

- `check-plugin --load`：**✓ no problems found**（0 fail 0 warn；真 import + 钩子应答过）
- `check-registry registry.json`：**✓ magpie reads it whole**
- `accept-plugin --sandbox`：**✓ magpie accepts this plugin**（独立沙箱里 `magpie plugin add` 真装上，
  `list` 打出五张卡：cpa-mimo 3 / cpa-qoder 15 / cpa-trae 14 / cpa-workbuddy 6 / cpa-zcode 11 个模型）
- `check-privacy --all`：4 条命中全在 `upstream/` 只读快照里，npm files 白名单已排除，
  **发布物实测不含 upstream**（解压 tgz 验证过）
- 自家 `check.mjs` 的 slug 规则同步放行 npm scoped 名（@scope/name 的 name 段仍走 slug 校验）

### 明确没做的（skill 红线）

- **没动用户已装的 magpie**：已装插件只做过只读扫描（查 provider id 撞车——`cpa-*` 五个 id
  与本机 13 个已装插件无冲突）；沙箱用完即 `remove`
- 没改任何 provider 钩子/头族/领取逻辑；360 条回归全绿

**未验证的**：真实厂商登录与真请求（沙箱无凭据，skill 明说 sandbox 证明不了这两件事）。
---

## 0.5.0：重新对齐 cpa-multi-plugins 当前源码（2026-12-18）

源：`D:\\Download games\\cliproxyapi` 下作者自维护的 cpa-multi-plugins（已无外部上游）。
本次对齐的当前版本：**workbuddy 0.9.68 / qoder 0.8.70 / trae 0.12.86 / zai 0.4.5 / mimo 0.2.18**。
此前版本（0.4.4）基于 2026-10 快照 + 逐次补丁；这版把 11-12 月累计的协议/行为变更补全。

### WorkBuddy（0.9.68 / 官方桌面 5.13.1）

- **版本串**：5.13.1 / CLI **2.185.0**；新增 **X-Agent-Core: agent-cli**；
  X-IDE-Version 跟到 5.13.1；登录端点 UA 不变（CLI/2.108.1 CodeBuddy/2.108.1）
- **头族**：新增 **X-Agent-Runtime: other**、**X-Agent-Type: main**、**X-Agent-Core: agent-cli**、
  **X-Tenant-Id / X-No-Tenant-Id**（与 X-Enterprise-Id 成对）
- **会话头形状**：X-Conversation-ID / Request-ID 用 growthClientToken（虚线 hex，非 v4）；
  CN 的 X-Conversation-Message-ID 用官方 CLI 的 **32 位 hex**（Global/Intl 保持虚线），
  **X-Request-ID 与 Message-ID 同值**
- **onlyReasoning effort 默认值**：deepseek-v4.1-flash / deepseek-v4-pro / glm-5.2/5.3/5.4 /
  kimi-k2.8 / kimi-k3 / minimax-m4 / step-5 → high，minimax-m3.1 / space-bunny → max；
  仅当请求没给 effort 时补（显式 none/off/low 不覆盖；WORKBUDDY_EFFORT_DEFAULT=off 可关）
- **reasoning_content 回填**：开启 thinking 时每条 assistant 历史补齐字符串 reasoning_content
  （缺失补空串）——直接改善上游 prompt cache 命中
- **cache_retention 默认 long**（CODEBUDDY_DISABLE_PROMPT_CACHING_1H / WORKBUDDY_DISABLE_PROMPT_CACHING_1H 可切 short）
- **历史 reasoning 折进 \<thought> 改为 opt-in**（默认关；WORKBUDDY_INLINE_REASONING=1 恢复旧行为）
- **11-128 带横线渠道风控**识别（此前只认 11128，真实 11-128 会被错分到账号故障）
- **11-18 脱敏补丁**：`tokens prefixed with @...`、`relative paths resolve from the workspace root`、
  裸 harness 名 → 对应安全措辞（11128 累积规则）
- 静态引导模型表更新到 2026-12 现役 CN 目录（16 个；auto/hy4-preview 已下架）

### Qoder（0.8.70 / 官方桌面 0.6.9）

- **身份串**：COSY_VERSION / billing version / signed payload 的 cosyVersion 全部 **0.6.9**；
  推理 UA 改用官方 Electron UA（Qoder CN/0.6.9 Chrome/150.0.7871.250 Electron/43.8.4）
- **10605 排队票据（queue_retry.js 移植）**：解析嵌套 RESOURCE_LIMIT/CALL_COUNT_LIMIT 票据；
  队头票据（queueCount=0）快速重试最多 4 轮（700ms 间隔）；浅队列（<=5）耐心 75s（单轮上限 90s，
  每模型 5 分钟只等一次）；深队列 >15s 直接快速失败；总等待预算 240s；每模型 12s/5min pacing 门
- **115 agent 配额耗尽**：识别嵌套 `agentLimitResetTime`，返回 429 可读错误（带重置时间与 retry-after），
  不进入排队重试、不误判登录失效
- 流式/非流式两条路径都先探测首帧/首包，再决定重试或交回

### Trae（0.12.86）

- **缓存 usage 维度**：把上游 token_usage 的 cache_read/cache_creation_input_tokens（含 *_total 兜底）
  带进回包，并补 prompt_tokens_details.cached_tokens / cache_creation_tokens（CN + Intl）
- **DSH 开场句脱敏**：system/历史消息里的 `You are an AI agent powered by DeepSeek Harness` 三变体替换
- **444 volc-dcdn 边缘拒绝**：请求级 400（不冷却账号）
- **本地应答缓存**（TRAE_CACHE=1 才开启，默认关）：相同出站 body → 回放原始 SSE，命中改写为
  cache_read_input_tokens=prompt_tokens；TTL/LRU/大小/共享或按账号隔离，全部环境变量可调

### ZCode（0.4.5 / 官方桌面 4.2.1）

- **identity 版本 4.2.1**（4.0.0 → 4.1.2 → 4.2.1）；身份头补 **X-Os-Version**
- **GLM-5.4 加回目录**（2026-12-04 决策；只持有 5.4 权益的账号可用，仍用 zai- 前缀别名）
- **领取防风控护栏（claim-guard.mjs）**：
  - 3012 → 账号指数 hold（30m × 2^(strikes-1)，上限 6h）+ **全局 edge hold 10 分钟**
  - 3002 → 账号指数 hold；成功/已领 → strikes 清零；quota_exhausted 1h、captcha 10m、login_required 30m
  - 同 IP 账号间串行 **45s**（同账号不等待）；冷却期内 checkin 直接 failed、不发任何请求
  - 护栏状态落盘（cpa-zai-claim-guard.json），跨 magpie 调用/重启持久

### MiMo（0.2.18）

- 0.2.17 → 0.2.18 仅 auth parse 的 host-owned 字段回填（CPA 宿主面板代理字段），
  magpie 无对应宿主字段，协议层零变化。

### 测试

新增/更新：
- `tests/workbuddy-payload-2026-12.test.mjs`（9）
- `tests/workbuddy-headers.test.mjs`（11，5.13.1 头族）
- `tests/qoder-queue.test.mjs`（9，10605/115）
- `tests/trae-2026-12.test.mjs`（8，cache usage/blocklist/444/response cache）
- `tests/zai-claim-guard.test.mjs`（6，3012/3002/edge hold/serial gap）
- 既有测试随版本号/模型数更新（zai 12 模型、4.2.1；qoder cosy 0.6.9）
全量 **393 / 393 / 0**。

**未做的**：
- WorkBuddy 的 TLS ClientHello 指纹（Go 用 tls-client 模拟 Chrome_133；Node 内置 fetch 做不到，零依赖约束下不引入外部库）
- WorkBuddy/CP 的 debug dump、面板、host-owned 字段等 CPA 宿主侧设施
- 真正的登录/对话/领取（本机无账号；全部离线验证）
---

## 0.5.1：Trae CN 3.4.38 版本串对齐（2026-12-18）

源：`trae-patched-source` **0.12.87**（DLL 8,732,672 B，2026-12-18 14:47）。
官方 Trae CN 自更新到 **3.4.38**（12-16 构建，buildVersion 2.3.119685）。

- `CN.ideVersion`: 3.4.25 → **3.4.38**（SOLO 头族的 x-ide-version、UA Trae/{ver}、
  OAuth 的 IDEVersion、AppVersion 全部跟随）
- 新增 `CN.ugIdeVersion`：**3.4.18 → 3.4.38**（源里 ug 系 App-Version 是独立常量，
  3.4.25 那次漏同步，本次一并补上）；ugHeaders 的 `app-version` 改用它
- `IdeVersionCode` 保持 **20260820**（模型表实测依据；3.4.38 的 traeVersionCode=20250325
  是另一套编码体系）
- 协议头族零变化：3.4.25 vs 3.4.38 的 harness.dll chat 所需头一致（仅多一个无关的
  可选头 X-Trae-Exec-Review-Capability）

测试：`tests/trae-version.test.mjs` 更新为 3.4.38，并断言 ugIdeVersion 独立。全量 393/393/0。
---

## 0.5.2：Trae 签到修复（2026-12-18）

- `x-device-id` 改为每次签到尝试新铸的 16 位数字串（源 v0.12.65+ 的
  NewCheckinDeviceID 语义），不再使用登录 deviceId（登录 deviceId 会 9074）；
  同一轮 status→claim→回查仍配对同一个 did。
- 探测顺序改为 body 外层 × scheme 内层；9074 只跳过同 body 的 Bearer，
  全 9074 时保留 9074 原文，不再被 Bearer 的 1001 覆盖成「not able to authenticate」。
- 源 doJSON 的 444 边缘拒绝重试一次；HTTP 非 2xx / 非 JSON 不再被当成 code=0。
- 状态查询失败消息带上业务 code，方便区分 9074 与登录失效。
- 新增 tests/trae-checkin.test.mjs（6 条，mock fetch）。全量 399/399/0。

真机验证：用户08406190335 签到成功 +150（基础 50 + 加码 100）；同一轮 9074 的账号
用户0781449590 属上游临时限流，需稍后重试。
---

## 0.6.0：额度抓取对齐 magpie 社区插件 + 社区图标名（2026-12-18）

按用户要求对照 magpie-community 的对应实现，重做 WorkBuddy / Trae 的额度抓取（MIT 归属见
NOTICE.md）。本包仍是零依赖 JS；不引入社区包。

### WorkBuddy（对照 `@magpie-community/opencode-workbuddy-auth@0.2.75`）

- 主路径改用 `POST /billing/meter/get-user-resource-summary`（**没有 /v2 前缀**）；
  请求头对齐社区 meter：`User-Agent: WorkBuddy/<app>`、`X-Product: SaaS`、
  `X-IDE-Type: WorkBuddy`、`X-User-Id`、`X-Domain`、`X-Enterprise-Id`/`X-Tenant-Id`。
- 按 `CreditGroups` 拆分窗口：`plan_base` → **Credits**，其它 → **Extra credits**；
  两者都有时再加 **Total credits** 作为参与路由的总窗口（前两条 `aside`）；
  无 `CycleTotalCapacity` 的包归 **Prepaid credits** 钱包窗口。
- 没有 Packages 时走企业 `/billing/meter/get-enterprise-user-usage`；
  summary 失败/为空时回退旧 `/v2/billing/meter/get-user-resource` 明细 + 原聚合口径。
- 实测 8 个账号：计划 `体验版`，Credits 0/500、Extra credits 与 Total credits 正常拆分。

### Trae（对照 `@magpie-community/opencode-trae-auth@0.2.76`）

- `ide_user_ent_usage` 请求体改为 `{"require_usage":true,"req_source":0}`。
- 额度窗口补上社区 `credits()` 的 `free`（零价包剩余）、`resetsAt`、`runsOutAt`/`runsOut`
  （最早到期包及其会损失的积分）。
- **4011 限流统一映射为 429 `rate_limit_error`**（流内帧与 HTTP 路径都改）；
  不再作为 HTTP 400 / 登录失败返回。

### 图标

- 五个 provider 改用 magpie 内置的社区图标（PNG data URI 内嵌）：
  `workbuddy-color` / `trae` / `qoder` / `mimocode` / `zai`；
  插件级图标（package.json magpie.icon）仍是本包自绘标记。
- `scripts/make-icons.mjs` 同步更新：只生成插件图标，不再覆盖 provider 图标名。

测试：新增/更新 WorkBuddy 拆分与回退、Trae free/到期/4011 测试；全量 **402 / 402 / 0**。
---

## 0.6.1：Z.ai 登录适配 upstream 4.0（copy 下线 → project access token，2026-12-18）

用户登录 cpa-zai 时上游返回：

```
zai api key copy 失败：复制 API Key：HTTP 200 code=404 msg=接口不存在: /v1/organization/…/api_keys/copy/…
```

z.ai CLI 4.0 已不再读取 key 的 `secretKey`（删除 Copy Secret），社区
`magpie-community/plugins packages/zai` 的做法是改用 **project access token**。
本版按同一流程补齐：

- `resolveCodingPlanCredential`：copy 端点在 403 / 404（或业务码 403/404）时，
  不再判登录失败，改为 POST
  `/api/biz/v1/organization/{org}/projects/{proj}/api_keys/{apiKeyId}/access_tokens`
  （`{clientType:"zcode", clientVersion:"4.2.1"}`），拿 `accessToken` + `expiresAt/expiresIn`。
- 登录后的 auth：`access` = 项目访问令牌；`expires` = 令牌到期时间；
  `metadata` 记录 `credentialMode:"project-token"` / `apiKeyId` / `orgId` / `projId` /
  `baseToken`，供续期使用；`jwt` 与账务平面不变。
- `auth.refresh`：项目访问令牌账号在到期前用保存的 biz token 重新申请
  （`REFRESH_LEAD_MS` 改为 2 分钟；老 `{id}.{secret}` 永久 key 仍返回 undefined）。
- loader：项目访问令牌不是 `{id}.{secret}`，跳过 V4 签名与 401 重签梯子，
  直接以 Bearer 发请求。
- 大模型（BigModel）copy 仍保持原来的 best-effort / 裸 key 兜底。
- 新增 project-token 登录、续期、auth 形状测试；全量 **404 / 404 / 0**。

真机登录需要你重试一次（我这边没有新的 OAuth 登录态无法替你点浏览器）。
---

## 0.6.2：Z.ai 登录链路网络重试（2026-12-18）

用户点击 cpa-zcode 的「CLI 登录（国内 BigModel）」，浏览器登录完成后出现：

```
EPROTO: The TLS handshake failed. Does the server speak TLS on this port?
```

复现：用 magpie 自带 Bun 走全局代理（127.0.0.1:7897）请求
`https://bigmodel.cn/api/biz/customer/getCustomerInfo`，同一主机连续两次请求
第一次 EPROTO、第二次 200 —— 是代理链路的瞬时 TLS 握手失败，不是接口/账号问题。

- 登录业务链增加 `reqRetry`（最多 3 次；只对完全没收到 HTTP 响应的网络错误
  EPROTO/ECONNRESET/ETIMEDOUT/EAI_AGAIN/ENOTFOUND/… 重试，HTTP 4xx/5xx 与业务码错误不重试）。
- 覆盖：z/login、getCustomerInfo、api_keys 列表/创建、copy、access_tokens。
- 新增回归测试（第一次 EPROTO 后重试成功）；全量 **405 / 405 / 0**。
---

## 0.6.3：Qoder 额度网络重试 + 0 积分说明（2026-12-18）

现象：cpa-qoder 额度偶尔显示「额度接口不可达：ECONNRESET」；网络恢复后又显示
「上游没有返回可读的积分池」。

排查：

- 本机全局代理链路偶发 ECONNRESET/EPROTO（与之前 WorkBuddy 额度同一原因）；
- 直连 5 个 qoder 账号，`GET /api/v2/quota/usage` 全部 HTTP 200：
  `userQuota {total:0,used:0,remaining:0}`、`isQuotaExceeded:true`、`userType:personal_standard`，
  计划接口返回 `plan_tier_name:"Free"` —— 账号本身是 Free 套餐、额度为 0，接口是通的。
- 所以 ECONNRESET 是代理瞬时故障；「没有可读积分池」是账号 0 额度的旧文案。

本版：

- qoder 额度/计划请求加网络重试（最多 3 次，只重试无 HTTP 响应的 EPROTO/ECONNRESET 等）。
- 200 但 userQuota 0/0 + isQuotaExceeded=true 时明确提示：
  「该账号当前没有可用积分（Free 套餐：userQuota 0/0，isQuotaExceeded=true）——额度接口正常，是账号本身额度为 0」，
  不再误报成接口错误。
- 新增两条测试；全量 **407 / 407 / 0**。
---

## 0.6.4：Trae 4011 的真因——设备形状（16/32 → 15/64，2026-12-18）

用户反馈：部分 cpa-trae 账号长期显示「Trae 上游限流（code 4011）」。

实测排查（7 个账号 × 5 个模型，直连 + 代理 + 不同请求头）：

- 与出口 IP 无关：同账号直连 IPv6、全局代理两条链路都 4011；
- 与客户端版本无关：3.4.25 / 3.4.38 都 4011（源 BUILD.md 也有同样记录）；
- **与设备形状有关**：Trae CN 的模型服务要求
  `x-device-id` = 15 位纯数字、`x-machine-id` = 64 位 hex（客户端 device service
  注册的形状）。本插件历史版本发的是 **16 位数字 + UUID**，同一账号、同一请求，
  换成派生 15/64 立刻返回 200 `event:metadata`。
  依据：magpie-community/plugins `packages/trae`（0.2.71 起改 15/64，old 16/32
  被 4011；§"The shape is not all that decides though" 也记录了 plugins#2409 类纯拒绝）。

本版：

- `src/providers/trae/device.mjs`（新增）：形状判定、按 uid **稳定派生** 15/64 设备、
  偏好落盘（`~/.cache/magpie/trae-device/<hash>.json`，不含 token）。
- 新登录直接铸 15/64（CN/SOLO）；Intl 保持 19 位 + 32 hex。
- 存量账号（metadata 里是旧形状）：收到流内 4011 时用派生 15/64 **重发一次**，
  成功就记住，之后聊天直接用这套设备；派生设备也被拒则记 `blocked`，以后不再多打上游。
- 4011 的 429 文案改为「已按 15 位设备 id + 64 位 machine id 重试过，仍被拒 → 上游按账号
  拒绝，不是登录失效，不要密集重试」。
- 新增 7 条设备测试；全量 **414 / 414 / 0**。

实测（插件 loader 直连真上游）：修复前 7/7 账号 4011；修复后 5 个账号立刻 200，
剩下 2 个仍被拒（属 plugins#2409 那类纯账号拒绝，或正处于探测打出的限流窗口）。
---

## 0.6.5：WorkBuddy 提示词缓存不命中 + 缓存用量不可见（2026-12-18）

现象：cpa-workbuddy 的响应里 `cached_tokens` / `cache_write_tokens` 永远是 0，
magpie 用量面板看不到任何缓存，同一个长前缀发十遍也一次都不命中。

对照实验（同账号、同前缀、同 body，只改请求头）：

| 会话头 | prompt | cache hit | cache miss | credit |
|---|---|---|---|---|
| 每次新 conversation-id（旧行为） | 2433 | **0** | 2433 | 0.09 |
| 复用同一套 conversation-id | 2433 | **2304** | 129 | **0.01** |

两个根因：

1. **每个请求都新铸 `X-Conversation-ID` / `X-Conversation-Request-ID`**。
   WorkBuddy 的提示词缓存**按会话**算，随机会话 id 让缓存永远 miss，
   而且每次都是全额计费（0.09 vs 0.01，贵 9 倍）。
2. **`normalizeUsageFrame` 只搬 prompt/completion/total**，把上游给的
   `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens` /
   `cache_read_input_tokens` / `prompt_cache_write_tokens` / `credit` 全丢了，
   于是即使命中，宿主看到的也是 0。

本版：

- 新增 `src/providers/workbuddy/conversation.mjs`：按社区 workbuddy 的口径生成会话 id——
  优先用入站请求头里的 session/conversation 标识 → 其次「这条对话的第一条 user 消息」
  → 都没有就按账号稳定（**绝不随机**）；每账号一份 salt 落盘
  （`~/.cache/magpie/workbuddy-conv/`），magpie 重启后同一条对话的 id 不变；
  同一次「用户发送」的多步（重试、工具结果回传）共用 request id，下一轮换新的。
- `chatHeaders(auth, { conversation })` 接受给定 id，缺省才随机（登录等一次性请求）。
- `normalizeUsageFrame` 归一缓存字段到 `prompt_tokens_details.cached_tokens` /
  `cache_write_tokens`（另附 `cache_miss_tokens`、`credit`），
  DeepSeek 系与 Anthropic 系拼写都认。
- 新增 9 条测试；全量 **423 / 423 / 0**。

实测（走插件真实 loader，同一对话连打三次）：

```
try1 cached=0     miss=1236 credit=0.05
try2 cached=1024  miss=212  credit=0.01
try3 cached=1024  miss=212  credit=0.01
```
---

## 0.6.6：Z.ai 签到验证码铸造更稳（2026-12-18）

现象：在 cpa-zai 点「立即签到」，弹出：

```
需要验证码 · zcode-v3-start-plan 需要验证码：需要验证码，但自动铸造失败：
验证码铸造失败：sdk-load-failed（需要可见窗口；阿里云可能识别了自动化环境）
```

说明该次**领取没有成功**（停在验证码这一步，没有发出带 param 的 claim 请求）。

排查：复现出同样的 `sdk-load-failed`，用 CDP 抓 Edge 网络事件发现是加载
`o.alicdn.com/.../AliyunCaptcha.js` 时瞬断（`ERR_CONNECTION_RESET` /
`ERR_SSL_BAD_RECORD_MAC_ALERT`）；随后立刻手动重铸两次都成功（3.6s / 9.2s）。
属于网络抖动，不是阿里云识别自动化。

本版：

- `claim.mjs` 新增 `mintWithRetry`：默认铸造器遇到 `sdk-load-failed` /
  `sdk-load-timeout` / 网络类瞬时错误时，重开 Edge 重试一次；真正的
  `sdk-fail` / `clicked-no-success`（阿里云识别自动化）不重试，避免白弹窗。
- 「已发现 plan」这条路径（`claimPlan`）也改为先读 `client/configs` 的
  动态 sceneId/prefix/region 再铸造（之前只有按日期枚举路径带了动态配置）。
- 新增 2 条重试/不重试测试；全量 **425 / 425 / 0**。

注：截图里那次点击**没有领取成功**——需要重试一次（装好 0.6.6 后再点「立即签到」），
或去 Z.ai 官方客户端手动领取。
---

## 0.6.7：Z.ai 签到验证码铸造稳定性（2026-12-18）

0.6.6 加了瞬时失败重试后，实测仍偶发 `sdk-load-failed`（Edge 加载
`o.alicdn.com` 的阿里云验证码 SDK 时连接被重置）。进一步定位与修复：

- **根因**：Edge 访问 `o.alicdn.com` 偶发 `ERR_CONNECTION_RESET` /
  `ERR_SSL_BAD_RECORD_MAC_ALERT`；而 Node/curl 直连同一 URL 稳定 200。
  另外直接以 chat.z.ai 首页作为落地页会并发大量资源，更容易把连接挤断。
- **修法**：
  - Node 侧先下载验证码 SDK（3 次重试），下载到内存后作为**内联脚本**注入页面，
    完全绕开 Edge 的网络路径；只有下载也失败时才退回 `<script src>`。
  - 落地页改用同源轻量页 `/robots.txt`（秒开），并等待 document.body/head 就绪
    再注入——避免 1.2s 时 body 还没解析出来导致 `Cannot read properties of null`。
  - Edge 直接带落地页 URL 启动，不再 about:blank → Page.navigate。
- 实测：连铸 5 次 **5/5 成功**（4.6s / 4.9s / 10.8s / 13.6s / 5.7s）。
- 保留 0.6.6 的瞬时失败重试与 `client/configs` 动态验证码配置。
- 全量 **425 / 425 / 0**。
---

## 0.6.8：Z.ai 领取补回 X-Device-Mid（2026-12-18 21:00 实测）

21:00 活动开放后，tvav3y 领取仍返回 `3001 Invalid request parameters.`，
带/不带验证码都一样。对照实验（同一 plan_id + 新铸验证码）：

| 请求 | 结果 |
|---|---|
| 不带 `X-Device-Mid` | HTTP 400 `code 3001 Invalid request parameters.` |
| 带 `X-Device-Mid`（由 uid 稳定派生） | **HTTP 200 `code 0`，Start Plan 领取成功** |

结论：新一期活动（campaign-gated）要求领取请求带 `X-Device-Mid`；旧结论
「官方 claim 不带 X-Device-Mid」已过时，源 `claim.go` 现在也是「有 DeviceMid 就带」。

- `claimHeaders` 增加 `X-Device-Mid: deviceMidFor(uid)`（与 usage/发现通道同一个稳定值）。
- 更新对应测试断言；全量 **425 / 425 / 0**。
- 实测：21:00 后用新请求成功领取 `zcode-v3-start-plan-1218-e38c`
  （`user_plan_id=upl_2133910683302490112`，HTTP 200 code=0）。
---

## 0.6.9：Z.ai 领取遇到 3007 时换新码重试（2026-12-18）

21:10 多账号连领结果：3/5 成功（tvav3y、jo6za5、pa6pgu，各 +100,000,000 tokens），
2 个账号（主账号、ermlwy）在验证码校验阶段被回
`3007 Captcha verification failed`——偶尔某次铸造出的 param 会被上游拒绝，
而再铸一次就能过（实测新铸的 param 均为 280 字节有效码；此前还见过 84 字节异常码）。

- `claimPlan` 改为最多 3 轮：带码仍回 3007 时，重新铸码（新开 Edge 窗口）再试；
  3 轮都失败才按 captcha 返回。
- 新增 1 条重试测试；全量 **426 / 426 / 0**。
- 领取到的额度包会在当晚 23:00 左右生效（billing 列表届时才出现）。
---

## 0.6.10：成功领取后清掉多余冷却（2026-12-18）

主账号 21:23 领取：第一个 plan 成功，第二个候选（base start-plan）又回
3007 且铸码时 Edge 被人为关闭（`Inspected target navigated or closed`），
循环里的 `noteClaimOutcome("captcha")` 把已成功的账号写进了 10 分钟冷却。

- `checkin.mjs`：`anySuccess` 为真时最后再调一次 `noteClaimOutcome(auth, "ok")`，
  清掉本轮其它候选留下的 captcha 冷却（不覆盖任何真实风控 hold——有成功才清）。
- 全量 **426 / 426 / 0**。
---

## 0.6.11：正确显示 Start Plan 额度（2026-12-18）

领取后卡片仍显示「上游没有返回任何额度包」。查 billing/balance 原始返回
（tvav3y / 主账号）：

```json
{"data":{"plans":[{"user_plan_id":"upl_…","plan_id":"zai-v3-start-plan-1218-e38c",
  "name":"ZAI WEEKEND BUILD","status":"active","starts_at":…,"ends_at":…,
  "entitlements":[{"show_name":"GLM-5.4","grant_units":100000000,
  "unit_type":"token","effective_at":1797606000}]}],"balances":[]}}
```

额度在 `data.plans[].entitlements[]` 里，而不是 `balances`；旧代码只看
`balances`（和旧形状的顶层 `entitlements`），于是把刚领到的 Start Plan 判成没额度。

- `usage.mjs` 解析 `plans[]`：
  - **待生效**（`effective_at` > `server_time`）：显示文本窗口
    「GLM-5.4 · ZAI WEEKEND BUILD（待生效） +100,000,000 token · 12/18 23:00 生效」，
    并留一条 `balance: 0` 的「ZAI WEEKEND BUILD 可用额度」窗口保证 core 可路由。
  - **已生效**：优先用 `balances` 里的实际 used/remaining；没有对应行时按
    `grant_units` 兜底成 `amount:0 / limit:grant / until:ends_at` 窗口。
  - 套餐名：只有 gift plan 的账号显示 `ZAI WEEKEND BUILD`；同时有 coding-plan
    额度的账号保留 coding 标签，并追加 Start Plan 待生效窗口。
- 新增 3 条 usage 测试；全量 **429 / 429 / 0**。
---

## 0.6.12：Start Plan 聊天通道（2026-12-18）

23:00 额度生效后，通过 magpie 调 `cpa-zcdoe/glm-5.4` 仍返回
`403 zcdoe_no_resource_package / 1113 Insufficient balance or no resource package`。

原因：Start Plan 的免费额度**不在 coding-plan 的 OpenAI 兼容网关**
（`api.z.ai/api/coding/paas/v4` + project token）里；它走官方客户端的
**Anthropic Messages 网关**：

```
POST {ZAI_API}/zcdoe-plan/anthropic/v1/messages
Authorization: Bearer {plan JWT}   ← 不是 project token
```

而且网关做内容检查：缺官方 system 三块 / context_prefix 首轮 / 客户端头
（X-Title: Z Code@electron、X-Z-AI-Agent: glm、X-Device-Mid、x-zai-session-type 等）
会回 405 + 3012「Unsupported client」。

本版新增 `src/providers/zcdoe/startplan.mjs`（移植自源 anthropic.go /
anthropic_sse.go / system_prompt.go）：

- `startPlanEligible`：读 billing/balance，判断当前是否有**已生效**且覆盖该模型的
  Start Plan entitlement（60s 缓存；未生效/花光/未覆盖自动回退 coding 路径）。
- `buildStartPlanBody`：OpenAI → Anthropic Messages + 官方 system 三块 +
  context_prefix 首轮 + cache_control + metadata.user_id（含 GLM-5.4 effort/thinking）。
- `startPlanHeaders`：plan JWT + 官方客户端头族 + 稳定 X-Device-Mid / x-session-id。
- 响应转换：Anthropic JSON / SSE → OpenAI chat.completion(.chunk)，保留
  reasoning_content、tool_calls、usage（cached/cache_write tokens）。
- loader：命中 Start Plan 时切到 Start Plan 网关；否则维持原 coding-plan 路径。
- 新增 6 条测试；全量 **435 / 435 / 0**。

实测：tvav3y 的 glm-5.4 非流式 / 流式都返回 200（reasoning + OK）。
---

## 0.6.13：Start Plan 缓存排查 + 工具定义稳定化（2026-12-19）

用户反馈 cpa-zcdoe 调 glm-5.4 记录里没有缓存。逐条查证：

- usage.jsonl 里 12-18 的 10 次调用（4 次成功：2 次 curl、2 次 DSH）确实
  `cache_read: 0`；但 12-19 11:35 的受控实验（同一前缀经 magpie 连发 5 次）
  记录到了 **`cache_read: 3648`**（`in: 29`）——说明插件转换与 magpie 上报都正常，
  只要上游返回 `cache_read_input_tokens`，记录里就会出现。
- 抓 Start Plan 网关原始 SSE：`message_delta.usage` 里带
  `cache_read_input_tokens`（命中时如 4928/4977、3648/3677），我们透明转成
  `prompt_tokens_details.cached_tokens`。
- 两次 DSH 大请求（in=290,467 / 301,057）本身 **system 与 tools 都变了**：
  system 55,331→55,144 字节，tools 70,145→70,575 字节；Anthropic 缓存按
  tools→system→messages 的字节前缀计算，前缀变了自然不命中。
- 网关缓存本身不稳定：完全相同的请求连发 5 次，命中 1~3 次，其余 0 或 3008；
  固定/随机 request-id、trace-id、query-id 都不改变这一点，像是后端多节点/分片。
- 旧 `cpa/zcdoe-glm-5.4` 的 9300 万 cache_read 来自另一个 provider（旧 CPA 插件），
  不是 Start Plan 网关，不能直接对比。

本版：

- `buildStartPlanBody` 对 tools **按 name 排序**、对 `input_schema` 递归按键名排序，
  让「工具集合相同、顺序/键序不同」的请求得到逐字节一致的前缀（DSH 的 430B
  工具差异若只是顺序/键序，这一步就能救回缓存）。
- 保留「调用方 system 折进官方第三块」的做法：实测把它移出 system 会破坏
  大前缀缓存（命中从 3648 掉到 192），所以不改。
- 全量 **435 / 435 / 0**。

结论：插件侧能做的都做了；只要请求前缀一致且网关路由到有缓存的节点，就会命中。
若 DSH 每轮都改 system/tools，前缀不同无法缓存；网关节点不稳定也无法从客户端解决。
---

## 0.6.14：Trae 签到重试（EPROTO / 9074 换新设备号，2026-12-19）

现象：cpa-trae 卡片显示「429 限流 · 12月18日 18:45 起」，自动签到也不生效。

排查：

- **429 限流是旧限流通知**：`limit-notices.json` 里 5 个账号的通知是
  12-18 18:45–18:58 写的，当时 4011 → 429（设备形状问题，0.6.4 已修）。
  magpie 的 limit notice 只在「该账号再次成功应答」或到时后消失；由于路由
  没再选中这些账号，通知一直留到现在。实测 7 个账号经插件 loader 全部 200（设备修复生效）。
- **签到逻辑本身正常**：12-19 直接跑 7 个账号，4 个 claimed +150；另外 3 个回
  `9074 当前参与用户太多`（瞬时），换新设备号重试有 2 个成功；主账号 12:21
  失败是 EPROTO（代理/TLS 瞬断，host 随后还重启了一次）。
- 全部 7 个账号现已签到成功/今日已签。

本版：

- `checkin.mjs` 增加重试：`9074` 或 EPROTO/ECONNRESET/TLS 等瞬时错误时，
  最多 3 轮，每轮铸新的 16 位设备号并等待 1.2s/2.2s；1001 登录失效不重试。
  （同轮 status→claim→回查仍共用同一个设备号。）
- 新增 1 条 9074 重试测试，更新全 9074 断言；全量 **436 / 436 / 0**。
- 清理了 `limit-notices.json` 中 5 个 cpa-trae 账号的旧 429 通知（保留其它 provider）。
---

## 0.6.15：Start Plan 403 修复 + 流取消（2026-12-19）

用户反馈 cpa-zcdoe 账号有 Start Plan 的 GLM-5.4 token，但调用显示 403。

查证：

- 23:43:14 的记录：主账号 `0e1b2a2a` 收到
  `1113 no resource package`（403），随后 magpie handed_on 给 jo6za5 成功；
  当时主账号 Start Plan 实际剩余 **24,463,998 token**（用了 75.5M），并非没额度。
- 403 文本来自 coding-plan 路径；说明这次请求没走 Start Plan。原因是
  `startPlanEligible()` 在**读余额失败（瞬断）时把 false 缓存了 60 秒**，后续请求
  直接掉到 coding 路径回 1113。
- 另外部分账号偶发 Start Plan `3008 进行中的请求过多`：除网关并发外，我们的
  Start Plan 流式响应在下游取消（DSH 超时/断连）时没有取消上游 body，可能泄漏
  in-flight 计数。

本版：

- `startPlanEligible` 三态：true / false / **undefined（没读到）**；网络错误与
  HTTP 非 2xx 不再缓存成 false，5 秒后可重试。
- loader：unknown 时先试 Start Plan、失败再回退 coding；`eligible===true` 时
  Start Plan 失败不再回退 coding（避免 3008 被掩盖成 403/1113）。
- `anthropicStreamToOpenAI` 改为自带 ReadableStream，`cancel()` 把上游 reader
  取消，释放 Start Plan 网关 in-flight。
- 新增 2 条测试（unknown 不缓存 / 流取消传导）；全量 **437 / 437 / 0**。
---

## 0.6.16：WorkBuddy 5.13.2 反风控同步（Turing X-Device-Token，2026-12-21）

本机 WorkBuddy 刚更新到 **5.13.2**。逆向 5.13.2 的 app.asar、CLI bundle 与原生
`turing_sdk.node` · `TuringShieldSDK.dll` 后确认：

- **聊天头族（CLI agent）**：与 5.13.1 逐字一致，只有 `X-IDE-Version` 从 5.13.1 →
  **5.13.2**；CLI 仍为 **2.185.0**（未变）。CLI 仍然发送
  `X-Agent-Core: agent-cli` / `X-Agent-Runtime: other` / `X-Agent-Type: main`，保留。
  （桌面 VLM 路径 5.13.2 去掉了这三个头，但插件走的是 agent-CLI 的
  `/v2/chat/completions`，不是 VLM 路径。）
- **新增设备风控头 `X-Device-Token`**：5.13.2 主进程通过
  `native/turing-sdk`（`turing_sdk.node` + `TuringShieldSDK.dll`）生成：
  `configure(channelId=109144, productName="WorkBuddy", productVersion="5.13.2")`，
  `fetchDeviceToken({usingCachedMessage:true, includesOutdatedMessage:true,
  includesDeviceInfo:true})` → `v3:AAAA…`（约 1.2KB）；按官方 5 分钟节奏刷新，
  首次最多等 2 秒，SDK 不可用则省略（不阻塞请求）。
- **插件实现** `workbuddy/turing.mjs`：复用用户本机安装的 WorkBuddy 的 SDK
  （零 npm 依赖、不打包 DLL）；动态发现 `%LOCALAPPDATA%\Programs\WorkBuddy\versions\*\resources\app.asar.unpacked\native\turing-sdk`，
  读取 product.json 的 channelId / realm / 版本；token 按进程缓存、后台预热；
  仅在 realm 与 product endpoint 匹配时发送（CN 安装 → CN 账号）。
- 注入位置：聊天、额度（billing/meter）、签到、`/v3/config` 列表；失败静默省略。
- 实测：聊天请求头含 `x-device-token: v3:…`（len ~1246）与
  `X-IDE-Version: 5.13.2`，HTTP 200；额度接口同样带 token 且正常返回。
- 新增 `tests/workbuddy-turing.test.mjs` 3 条；更新 5.13.2 断言；全量 **441/441/0**。
