# Qoder 移植台账

源：`upstream/cpa-multi-plugins/plugins/qoder`（Go，只读）。
规范：`docs/PORT-CONTRACT.md`。provider id `cpa-qoder` / 显示名 `CPA Qoder`（固定）。

Qoder 是**一个上游、两个区域**（CN `qoder.cn` / Intl `qoder.com`），区域是账号属性：
每个账号只能落在自己的 openapi / gateway 上，跨区会把目录发给错误的区域。

## 一、逐文件对应

| 产物 | 依据（Go） | 对应内容 |
|---|---|---|
| `context.mjs` | `main.go:78-111` `region.go` `models.go:27-45` | 区域表（website/openapi/gateway/redirect_uri）、client_id、COSY 版本、端点路径、静态模型表、续期提前量 |
| `cosy-key.mjs` | `sign.go:30-49` | 上游 RSA-1024 公钥（SPKI PEM）+ 运行期可解析自检 + `MAGPIE_QODER_COSY_PUBKEY` 覆盖 |
| `protocol.mjs` | `encoding.go`（全 52 行）、`sign.go:54-219`、`machine_identity.go:255-372`、`oauth.go:279-296` | 自定义 base64、键排序 JSON、AES-128-CBC 身份块、RSA 包裹、COSY 头与 md5 签名、设备身份派生、PKCE |
| `session.mjs` | `sign.go:51-61` `main.go:cosySessionFor` | 每账号 COSY 会话缓存（键 = 区域+uid+token 指纹），refresh 后失效 |
| `body.mjs` | `body.go:30-430` | 模型别名映射、开发者角色归一、空 assistant 轮补正文、图像拒绝、`agent_chat_generation` 请求体 |
| `models.mjs` | `models.go:225-300` | `GET /algo/api/v2/model/list?Encode=1`（带签名 body）→ 实时目录 → 快照 → 静态表 |
| `login.mjs` | `oauth.go:298-418,441-540` | 设备授权 URL 构造（PKCE + 派生 machine_id）、poll 轮询、PAT→jobToken 兑换、userinfo |
| `refresh.mjs` | `oauth.go:609-692` | 按 token 前缀分流（`drt-`→deviceToken/refresh；否则 jobToken/refresh→PAT 重换），串行 + 合并语义 |
| `loader.mjs` | `main.go:586-603` `body.go` `stream.go:957-1200` | COSY 头 + wire body、SSE `{statusCodeValue,body}` 解包、非流聚合、错误三档分流 |
| `usage.mjs` | `billing.go:172-308` | `GET /api/v2/quota/usage` + `/api/v2/user/plan` → 积分池窗口 |
| `index.mjs` | — | 六个钩子装配 |

## 二、T1 完成度

| 环节 | 状态 | 说明 |
|---|---|---|
| 登录 | ✅ 完成 | 设备授权（CN/Intl 各一条）+ PAT 粘贴（CN/Intl 各一条），共 4 个方式。URL 全本地构造，`authorize()` 零出网 |
| 续期 | ✅ 完成 | 两套凭据家族按前缀分流；`createRefreshLock` 串行；成功返回合并语义（access/refresh/expires/metadata） |
| 请求路径 | ✅ 完成 | COSY 签名（RSA 包 AES + CBC 身份块 + md5）、body 自定义 base64、SSE 信封解包、非流聚合、错误分流 |
| 模型目录 | ✅ 完成 | 实时 `/model/list`（签名 GET 带 body）→ 快照 → 15 个静态模型；全部 `vision: false`（上游 body 无图像字段） |
| 额度 | ✅ 完成 | 基础额度 + 赠送额度两条数量型窗口；专用包/组织池作 `aside`；套餐名来自 `/user/plan` |

## 三、没移植（T3，明确不做）

| 源文件 | 内容 | 不做的理由 |
|---|---|---|
| `campaign.go`(73KB) `checkin.go`(35KB) | 每日权益领取、Pro 升级包、campaign 分类学 | 契约 §六 列为 T3（活动领取）。且它对**模拟设备身份不可见**（`machine_identity.go:621-623` 实测结论），移植了也领不到 |
| `panel.go` `panel.html`(56KB) `management.go` | 面板 UI 与管理 API | 宿主自己画 UI（契约 §一） |
| `queue_retry.go` `cooldown.go` `scheduler.go` `round_state.go` | 10605 排队重试、模型冷却、跨账号调度 | 宿主负责重试/故障转移/并发（契约 §一） |
| `authfile.go` `adopt.go` `cache.go` `models_persist.go` | 账号文件读写、迁移、落盘缓存 | 宿主落盘；模型快照改走 `core/models.mjs` 的 snapshot |
| `usage.go`(全 247 行) `usage_note.go`(21KB) `credits_handler.go` | 用量上报到 CPAMP、本地台账、额度卡 note | 那是 CPA 宿主侧的用量泵，magpie 自己有 usage 通道 |
| `host_bridge.go` `host_auth.go` `lifecycle.go` `active_auth.go` | CPA host RPC 桥、生命周期 | 无对应物 |
| `image_upload.go`(20KB) | 图片上传通道 | 上游推理 body 没有图像字段，视觉请求本就不可用 |
| `umid_provision.go`(14KB) + `machine_identity.go:379-570` | 自动安装官方 `runtime-info` 二进制获取**真机**身份 | Node 插件不 spawn 外部可执行体；改用源的 `derivedMachineIdentity` 分支（纯 uid 派生）。代价写在 §六 |

## 四、实测依据（来自源仓库，非本次重测）

- **签名覆盖范围**：`sign.go:171-185` —— path 去 `/algo` 前缀，md5 覆盖 `payloadB64\ncosyKey\ndate\nbody\npathSig`。`qoder-protocol.test.mjs` 用独立重算锁住。
- **model/list 是带 body 的 GET**：`models.go:231-238` —— 签 `{}` 却不发会被 403 Signature invalid（3/3 复现）。
- **`source:"system"` 是推理触发点**：`body.go:317-328` —— 缺它上游不流式返回 `reasoning_content`。
- **图像不可用**：`body.go:288-303` —— 上游 `agent_chat_generation` body 无图像字段，纯图与图文混排都会失败。
- **200 信封内可带错误**：`stream.go:965-972` —— 只看 `body` 不看 `statusCodeValue` 会把错误吞成「成功空回复」。
- **OAuth 账号不许走 jobToken**：`oauth.go:609-622` —— 按 PAT 存在与否分流会把 OAuth 会话覆盖成 jobToken 对。
- **设备身份影响活动可见性**：`machine_identity.go:621-623` —— 模拟身份看不到定向活动行。

## 五、验证

```bash
node --test tests/qoder-*.test.mjs     # 57 条
node -e "import('./src/providers/qoder/index.mjs').then(m=>console.log(typeof m.qoderPlugin()))"
# -> function   （definePlugin 的返回值就是 async (input)=>hooks）
```

覆盖：自定义 base64 可逆与字母表、三段重排、键排序 JSON、设备身份的形状/稳定性/隔离、
AES-CBC 身份块可解回、md5 签名独立重算、19 个头集、PKCE、公钥可解析 + 环境变量覆盖、
请求体（别名/图像拒绝/developer/空 assistant 轮/slim/reasoning_effort/rune 截断）、
SSE 解包（信封/两层 JSON/[DONE]/200 内错误/元数据吞噬）、非流聚合、
loader 错误分流（401→登录失效、403→模型级、5xx→重试后 503）、续期四种路径 + 并发串行、
额度窗口、模型目录三级降级、config 合并语义。

## 六、已知脆弱点

1. **`authorize()` 是同步的，但设备身份依赖机器**：`machine_id` 由 uid 派生，登录前 uid 为空 →
   所有未登录账号共用同一个 `machine_id` 前缀。源里同样用空 uid 派生（`oauth.go:344`），行为一致。
2. **只有派生设备身份**：真机桥（`runtime-info`）没移植，所以活动/定向权益不可见。**不影响对话与额度**，
   只影响 campaign 领取——而领取本身是 T3。
3. **`max_input_tokens` 写死 180000**：源里 `model_config.max_input_tokens` 从不参与路由，模型目录的
   `max_input_tokens` 才是权威；静态表里的 context 也是照抄源表。
4. **额度是「百分比 used」**：`core/quota.mjs` 要求 `used` 是占比，所以把 `used/total` 交给它算，
   不是直接塞积分绝对值。上游改口径（比如 total 变成 0）时窗口会消失而不是显示 0%。

---

## 2026-12 同步（qoder 0.8.70）

- 身份串对齐官方 Qoder CN 0.6.9：COSY_VERSION / billing version / signed payload 三处一致；
  推理 UA 改为官方 Electron UA；billing UA 保持 `Qoder`。
- 新增 `queue.mjs`（`queue_retry.go` 移植）：10605 RESOURCE_LIMIT/CALL_COUNT_LIMIT 票据解析、
  队头（queueCount=0）快速重试 4 轮、浅队列（<=5）75s 耐心/90s 单轮上限、深队列 15s 快速失败、
  240s 总预算、每模型 12s/5min pacing 门。
- 新增 `agent-limit.mjs`（`agent_limit.go` 移植）：code 115 + agentLimitResetTime → 429 可读错误。
- loader 的流式/非流式两条路径都先看首帧再决定重试；SSE 帧内的 10605/115 同样识别。
- 未移植（沿用旧决定）：每日签到/campaign（T3）、面板、CPA 调度；TLS/浏览器不需要。


---

## 2026-12-18 额度网络重试 + 0 额度文案

- quota/usage、user/plan 加 reqRetry（只重试 EPROTO/ECONNRESET 等无响应网络错误）；
- 5 个账号实测 Free / userQuota 0/0 / isQuotaExceeded=true → 明确提示账号 0 额度，不误报接口错误。
