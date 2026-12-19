# ZCode 移植台账

源：`upstream/cpa-multi-plugins/plugins/zcode`（Go，只读）。
规范：`docs/PORT-CONTRACT.md`。provider id `cpa-zcode` / 显示名 `CPA ZCode`（固定）。

智谱 GLM **编码套餐**统一供应商：国际 Z.AI（`api.z.ai`）+ 国内 BigModel（`open.bigmodel.cn`）。
两条链路的协议形状完全相同，只有 base 与凭据解析链不同。

## 一、逐文件对应

| 产物 | 依据（Go） | 对应内容 |
|---|---|---|
| `context.mjs` | `main.go:79-99,344-345` `oauth.go:53-63` `models.go:17-49` | 源站/网关表、app 版本、plan/provider 归一、端点路径、11 个静态模型、start-plan 模型集 |
| `identity.mjs` | `identity.go`（全 188 行） | `g6n`（推理/门禁，含 `X-ZCode-Agent`）与 `TV`（账务/控制面，无 Agent、可选 `X-Device-Mid`）两套身份头、ASCII 门控、平台串、trace 五件套、SDK UA 后缀 |
| `signing.mjs` | `signing.go:53-529` | Client Request Signing V4：HKDF-SHA256 → HMAC 握手 → AES-256-GCM 解 Ed25519 私钥 → 每请求 Ed25519 签名 + 8-bit PoW；门禁 1h 正缓存/30-60s 负缓存；401 `VERIFY_*` 重签→永久 bypass；全程 fail-open |
| `login.mjs` | `oauth.go:90-374` `auth_keyres.go`（全 464 行） | CLI OAuth（init → 浏览器 → poll）、`{code,data,msg}` 信封解包、KeyResolver 全链（`z/login`→`getCustomerInfo`→`api_keys` 找/建 `zcode-api-key`→`copy` 取 secret） |
| `refresh.mjs` | `oauth.go`（无刷新端点） | 显式「不续期」：plan JWT 无 exp、聊天 Key 永久；只有 401/3012 才要求重登 |
| `models.mjs` | `models.go:17-149` | 固定目录（上游无模型端点）+ start-plan 收窄 |
| `loader.mjs` | `executor.go`（全 155 行）`stream.go:423-455` `signing.go:469-529` | OpenAI 兼容直通（不改 body）、g6n + trace + Bearer + UA 后缀、入站签名头剥离、签名重试梯子、业务码分流 |
| `usage.mjs` | `quota.go`（全 143 行）`plane.go:51-74` | `GET /zcode-plan/billing/balance`（TV 头 + 稳定 `X-Device-Mid`）→ 额度包窗口 |
| `index.mjs` | — | 六个钩子装配 |

## 二、T1 完成度

| 环节 | 状态 | 说明 |
|---|---|---|
| 登录 | ✅ 完成（含一处已批准的契约偏离，见 §七） | CLI OAuth 两条（Z.AI / BigModel）；poll 的 OAuth token **再走 KeyResolver** 换出 `{apiKeyId}.{apiKeySecret}` 才算完成 |
| 续期 | ✅ 明确不做（有依据） | plan JWT 无 `exp`、聊天 Key 永久；上游没有 refresh 端点。`refresh` 返回 `undefined` = 宿主「保持原样」 |
| 请求路径 | ✅ 完成 | OpenAI 兼容直通，body 全程不碰；身份头 + trace + V4 签名 + 401 重签梯子；不读流 |
| 模型目录 | ✅ 完成 | 11 个固定模型；start-plan 收窄到官方 3 个；无实时端点所以无快照（照抄源的行为） |
| 额度 | ✅ 完成 | balance 每行一个窗口：有总量走数量型、只有余额走钱包型；`expires_at` → `until` |

## 三、没移植（T3，明确不做）

| 源文件 | 内容 | 不做的理由 |
|---|---|---|
| `offpeak.go`(26KB) `claim.go` `claim_scheduler.go` | Off-Peak 错峰票务（取号/轮询/结算）、试用套餐领取 | 契约 §六 T3：错峰票务与活动领取；需要后台任务队列，宿主同步调用不支持 |
| `captcha_pool.go` `preview.go` | 阿里云验证码池、`billing/preview` | 验证码求解是 T3；且需要用户在浏览器里铸造凭据 |
| `anthropic.go`(25KB) `anthropic_sse.go`(18KB) `system_prompt.go` `zcode_system.json` | start-plan 的 Anthropic 翻译层（system 三块前缀、cache_control、thinking 预算、SSE 状态机） | 只在 **start-plan** 账号走 `zcode.z.ai/api/v1/zcode-plan/anthropic/v1/messages` 时用得到。我们统一走 coding-plan 的 OpenAI 兼容网关（`routeFor` 的默认分支，`executor.go:52-57`），整层不需要 |
| `plane.go`(9KB) | 权益平面路由：JWT 平面包的模型改走 anthropic 通道 + 1113 触发一次回退 | 与上一条同源（需要 anthropic 通道）。1113 现在按「该模型无资源包」给 403，只死这个模型 |
| `panel.go` `panel.html`(29KB) | 管理面板 | 宿主画 UI |
| `cooldown.go` `scheduler.go` `policy.go` `lifecycle.go` `host_bridge.go` `host_auth.go` `active_auth.go` | 冷却、调度、生命周期、host RPC | 宿主负责 |
| `authfile.go` `adopt.go` `preserved_persist.go` `cache.go` | 账号落盘、迁移、缓存 | 宿主落盘 |
| `usage.go` `usage_config.go` | 用量上报到 CPAMP | magpie 有自己的 usage 通道 |

## 四、实测依据（来自源仓库，非本次重测）

- **OAuth token 不是聊天凭据**：`oauth.go:317-321`（PROTOCOL §zcode）—— 必须经 KeyResolver。
  漏这一步的症状是「登录成功，一发消息 401」。
- **authorize_url 必须原样打开**：`oauth.go:10-23` —— 插件曾自己拼 `redirect_uri`，
  结果授权永不记录、轮询一直 pending（页面 JS 的门控是 `app_version > 3.9.1`）。
- **流程有效期约 5 分钟**：`oauth.go:140-150` —— `invalid_flow`/`3004` 要翻成人话。
- **签名消息换行连接**：`signing.go:1-28` —— 空格版本被上游拒绝（字节级实证）。
- **账务平面缺 `X-Device-Mid` → biz 3001**：`quota.go:8-12`。
- **业务码全表**：`anthropic.go` 的 `failure-provider-business-codes`
  （1261 上下文 / 1006 鉴权 / 1312 过载 / 1302-1305 限流 / 3007 安全校验 / 3001-3006 参数 / 3012 重登）。
- **1113 = 无资源包**：`plane.go:127-140` —— 只影响该模型，不是账号失效。

## 五、验证

```bash
node --test tests/zcode-*.test.mjs     # 40 条
node -e "import('./src/providers/zcode/index.mjs').then(m=>console.log(typeof m.zcodePlugin()))"
# -> function
```

覆盖：凭据两段式拆分、免签路径表、握手签名独立重算（含空格版本必须不同）、
**自造 AES-GCM `privateCipher` 再解回 Ed25519 私钥并用公钥验签**（salt/info/AAD/tag 全覆盖）、
AAD/secret 错误必须解不开、PoW 前 8 bit 为 0 与形状、401 `VERIFY_*` 分类、
fail-open（门禁不可达/关/单段凭据/已签名）、门禁开时七头齐全且业务签名可验、bypass 生效、
config 11 模型与 vision 归属、start-plan 收窄、refresh 不续期、
业务码分流（1113/1006/3012/3007/1312/1261/3001/裸 401/未知 4xx/5xx）、
loader 头集与入站签名头剥离、body 原样透传、成功响应不读流、
额度双拼写/钱包型/0 总量、`X-Device-Mid` 稳定性与「账务面不带 Agent 头」。

## 六、已知脆弱点

1. **不移植 start-plan / Anthropic 翻译层**：start-plan 账号仍能用（`routeFor` 里它们会走 anthropic
   通道），我们走 coding-plan 网关。若某账号**只有** start-plan 权益，它的模型集合已按官方目录收窄到 3 个，
   但这 3 个在 coding-plan 网关上的可用性未实测（无凭据）。PORT 如实记录，不假装验证过。
2. **额度口径**：上游 `total_units` 为 0 的包按钱包型显示余额；若上游改口径（总量恒 0），
   窗口会退化成钱包列表——不会崩，但路由排序输入会变弱。
3. **签名 fail-open 是刻意的**：门禁不可达时不签名直接发（与官方客户端一致）。这意味着
   签名从未生效时也看不到错误——诊断靠 `signing.mjs` 的 `states`（可用 `_stateCount()` 观察）。
4. **`authorize()` 里那次网络** —— 见下一节，单独留痕。

## 七、契约偏离：`authorize()` 里的一次网络（已获 Lead 批准，留痕）

**偏离的是什么。** `docs/PORT-CONTRACT.md` §五.2 要求「`authorize()` 必须立刻返回 —— 等用户/等网络
一律挪进 `callback()`」。本 provider 的 `authorize()` 会**等一次** `POST https://zcode.z.ai/api/v1/oauth/cli/init`
（实测 90–195ms，硬超时 5s）。

**为什么必须在这里出一次网。** CLI OAuth 的授权地址是**服务端铸的**：
`init` 返回 `{flow_id, authorize_url, poll_token, expires_at, poll_interval_sec}`，其中 `authorize_url`
带一次性 flow 标识，协议里**没有**任何可由客户端离线拼装的等价入口。
（对比 Qoder：它的 `https://qoder.com/device/selectAccounts?...` 完全由 PKCE challenge + machine_id +
client_id 在本地拼出，所以那个 provider 的 `authorize()` 是零出网的。）
宿主需要 `authorize()` **返回一个 url 去打开浏览器**；在拿到 `authorize_url` 之前，我们没有任何可返回的
真实地址。也就是说：不出这次网，这个登录方式根本无法启动，只能删掉。

**契约 §五.2 要防的是什么，为什么这里不是同一类。** 该条的理由是死锁，而死锁的成因是
「宿主在持锁状态下等一个人类动作（扫码/授权）」——那是分钟级、可能永远不来的等待。
这里等的是一个 5 秒内必定返回或超时的**机器握手**，且：

- 单次请求，不重试、不轮询；
- 5 秒硬超时（刻意从 8s 收到 5s：超过 5s 宿主侧观感就是「点了没反应」，而 5s 失败还能立刻给出可读提示）；
- **失败不抛**：`authorize()` 仍然返回一个可用对象（`url` 指向 `https://zcode.z.ai` 落地页，
  `instructions` 说明失败原因），且它的 `callback()` 会重新走一次 init 再轮询；
- 等用户、等授权、轮询 token 全部仍在 `callback()` 里。

**最坏情况是什么。** 宿主网络不可达且宿主在 `authorize()` 期间持有共享锁 → 该次登录最多阻塞 5 秒后
返回「初始化失败 + 可重试」的对象。除这 5 秒外没有别的后果：不写盘、不改账号、不发消息。

**什么时候该退回「粘贴回调 URL」。** 如果出现以下任一情况，应改为
「`authorize()` 只返回落地页 → 用户在浏览器完成授权 → 手动粘贴回调 URL → `callback()` 解析」：

1. 宿主实现改为在 `authorize()` 期间持锁等待（此时任何网络等待都会死锁）；
2. 上游把 `init` 的 P99 拉到 > 5s，或改成必须多次交互才能拿到 `authorize_url`；
3. 出现用户可见的「点登录没反应」投诉——先量 `init` 的耗时再判定是网络还是宿主。

**为什么不现在就写成可配置的降级路径。** 没有可用凭据，我无法验证「粘贴回调 URL」那条路能否真的
换到 token（`poll` 依赖 `flow_id` + `poll_token` 配对，粘贴来的 URL 里不一定带 `flow_id`）。
未经验证的备选路径写进去只会制造一个「看起来支持、实际跑不通」的分支——比留一条明确记录更糟。

---

## 2026-12 同步（zai 0.4.5 / 官方 4.2.1）

- identity 4.2.1 + X-Os-Version；GLM-5.4 加回目录（12 个静态模型）。
- `claim-guard.mjs`：3012 → 账号指数 hold（30m×2^(n-1)，上限 6h）+ 全局 edge hold 10min；
  3002 → 账号指数 hold；账号间 45s 串行；成功/已领清零 strikes；状态落盘跨调用持久。
- checkin 在冷却期直接返回 failed、不发任何网络请求；3012/3002 结果写入护栏。
- 未移植：claim_scheduler 的 5 分钟轮询（magpie 由宿主按天/手动触发）、面板、captcha 内存池。


---

## 2026-12-18 project access token（上游 4.0 移除 Copy Secret）

- copy 端点 403/404（JSON 200 + code 404「接口不存在」）时，按社区 zai 插件
  / z.ai CLI 4.0：POST `.../api_keys/{id}/access_tokens` 取短期令牌；
  `auth.access` 即令牌，`auth.expires` 交宿主管；refresh 提前 2 分钟重取。
- loader 对 project-token 跳过 V4 签名；BigModel 保留裸 key 兜底。


---

## 2026-12-18 登录网络重试（代理偶发 EPROTO）

- 登录业务链增加 reqRetry：只重试无 HTTP 响应的网络错误（EPROTO/ECONNRESET/…），
  覆盖 z/login、getCustomerInfo、api_keys 列表/创建、copy、access_tokens。
- 背景：本机 Bun + 全局代理访问 bigmodel.cn 偶发 TLS handshake 失败，同主机重试即成功。


---

## 2026-12-18 验证码铸造重试

- `sdk-load-failed` 实测是 Edge 加载 o.alicdn.com 阿里云 SDK 时的网络瞬断
  （ERR_CONNECTION_RESET / ERR_SSL_BAD_RECORD_MAC_ALERT），重开即成功。
- `mintWithRetry`：瞬时失败重试一次；sdk-fail / clicked-no-success 不重试。
- `claimPlan` 也带 client/configs 动态验证码配置。


---

## 2026-12-18 验证码铸造：Node 下载 SDK + 内联注入

- Edge 直连 o.alicdn.com 偶发 ERR_CONNECTION_RESET / BAD_RECORD_MAC；
  Node/curl 稳定 200 → 改由 Node 下载 SDK（重试 3 次）后内联注入页面。
- 落地页改同源 /robots.txt（轻量、秒开），等 body/head 就绪；Edge 带 URL 直接启动。
- 实测连续铸 5 次 5/5 成功。


---

## 2026-12-18 领取需 X-Device-Mid

- 21:00 活动开放后实测：claim 不带 X-Device-Mid → 3001 Invalid request parameters；
  带 uid 派生的 X-Device-Mid → HTTP 200 code=0 领取成功。
- 旧结论「官方 claim 不带」已过时；源 claim.go 现为有 DeviceMid 就带。


---

## 2026-12-18 3007 换码重试

- 多账号连领时偶发「Captcha verification failed」：新铸的码再试即可通过。
- `claimPlan` 最多 3 轮，带码仍回 3007 时重新铸码。


---

## 2026-12-18 Start Plan 额度在 plans[].entitlements

- billing/balance 的 `data.plans[].entitlements[]` 带 grant_units / effective_at；
  `balances` 在生效前为空。
- usage.mjs 解析 plans：待生效显示文本窗口 + 0 余额钱包；生效后用 balances 或 grant 兜底。


---

## 2026-12-18 Start Plan 聊天通道

- Start Plan 额度只走 Anthropic Messages 网关
  `{ZAI_API}/zcdoe-plan/anthropic/v1/messages`（plan JWT），不走 coding/paas/v4。
- 新增 startplan.mjs：balance 资格判断（60s 缓存）、官方 system 三块 + context_prefix、
  客户端头族、OpenAI↔Anthropic 请求/响应转换（流式与非流式）。
- loader 命中即切 Start Plan；未生效/花光/未覆盖自动回退 coding 路径。


---

## 2026-12-19 缓存排查

- 网关支持 cache_read_input_tokens；插件透明上报，magpie 记录可见 cache_read=3648。
- 网关缓存不稳定（同请求 5 次命中 1~3 次），且 DSH 的 system/tools 每轮变化会打断前缀。
- tools 按 name 排序 + schema 键排序，稳定等价工具集；调用方 system 仍折进第三块。


---

## 2026-12-19 Start Plan 403 修复

- 403/1113 是掉到 coding 路径：余额读取瞬断被缓存成 false 60 秒。
- eligible 三态；unknown 先试 Start Plan 再回退 coding；true 时失败不回退 coding。
- SSE 取消传导到上游，避免 3008 in-flight 泄漏。
