# MiMo 移植台账

源：`upstream/cpa-multi-plugins/plugins/mimo`（Go，MIT，快照见 `../../../../FORK.md`）
本目录：`src/providers/mimo/`

## 一、逐文件对应

| 本目录 | 源文件 | 移植了什么 | 没移植什么 |
|---|---|---|---|
| `context.mjs` | `main.go`（常量区 89-150）、`session.go:18-42`、`models.go` | provider id/名字、两条通道的 `X-Mimo-Source`、`X-Client-Version`、区域表 `regionBases`、模型目录（mimo-auto/flash/pro，1e6 上下文 / 128k 输出 / vision / tools / reasoning）、`mimo-auto→mimo-pro` 与 sk 通道的版本号映射、Cookie 头的 bundle 顺序、隐私字段清单 | 面板 logo URL、`management.go` 的配置字段 |
| `oauth.mjs` | `oauth.go` | X25519 密钥对、SPKI DER 作为 `pk`、`/authorize` 参数集与顺序、loopback 回调服务器、AES-256-GCM 解密（`ephemeralPub(32)‖nonce(12)‖ct‖tag(16)`，key=SHA256(ECDH)）、`{sk,uid,url}` 解析 | host 的 `AuthLoginStart/Poll` 轮询协议（magpie 用 `authorize→callback` 取代） |
| `exchange.mjs` | `exchange.go` | P1 `pass/serviceLogin`（`&&&START&&&` 框架、`nonce` 按字面数字保留）、P2 `clientSign=urlencode(base64(sha1("nonce=…&ssecurity")))`、`Set-Cookie` 解析、`userId→serviceToken→cUserId→<sid>_ph` 头序、区域候选（sgp/cn）与 sid 映射、`passToken` 失效的分类 | Cookie 罐的浏览器域/路径匹配（`buildCookieJarHeader`）—— 本包只保留可用的上游行 |
| `login.mjs` | `oauth.go`（`handleStartLogin/PollLogin/Refresh`）、`authfile.go`（`storedAuth`） | 三种登录：OAuth（loopback）、粘贴 sk（api 形态）、粘贴桌面 cookie（立刻兑换验证）；`authOfKey`/`authOfCookie`；续期语义（key 通道永不续；cookie 通道重铸） | auth 文件命名/归属判据（`authfile.go`）—— 落盘是宿主的事 |
| `loader.mjs` | `executor.go`、`stream.go`、`session.go`（头应用）、`policy.go`（错误） | 通道解析与端点、模型改写、隐私字段剥离、通道头、cookie 通道「一次重铸 + 一次重试」、错误三级分流、SSE 帧清洗（空 `tool_calls` 壳）、`mimoUnwrapFrame` 的「200 里带 error 才是失败」 | `stream_id` 异步泵（magpie 直接用 Response 流） |
| `usage.mjs` | `usage.go` | `GET /user/usage`（**percent 是剩余**）、`resetDate null ⇒ 无有效订阅`、`/user/xiaomi/subscription/self` 取 ACTIVE 的标题、cookie 通道的 401/302 重铸重试 | 后台 30 分钟扫一遍写 note（`startUsageNoteLoop`）—— magpie 自己定时调 `usage` |
| `mint-cache.mjs` | （无对应） | 本进程内记住刚铸出的 serviceToken，按账号键控，30 分钟 TTL | —— |

## 二、T1 完成度

| 能力 | 状态 | 说明 |
|---|---|---|
| `config` + 静态模型表 | ✅ | 3 个模型，未登录也有；vision/tools/reasoning 全显式 |
| 登录 · key 通道（OAuth） | ✅ | loopback 授权 + AES-GCM 解密；`authorize()` 立刻返回 |
| 登录 · key 通道（粘贴 sk） | ✅ | 远程/Docker 场景的兜底，无需浏览器 |
| 登录 · cookie 通道（粘贴登录态） | ✅ | 提交即兑换一次验证，失败直接报错 |
| 续期 | ✅ | key 通道 `expires: 0`（永不续，sk 是永久凭据）；cookie 通道重铸 ticket |
| 请求路径 | ✅ | 两条通道的端点/头/body 改写；cookie 通道自愈重试 |
| 错误分级 | ✅ | 模型不在 Key 允许范围 → 403 `model_error`（**不是** 401）；真掉登录 → 403 + 明确文案；5xx → 503（原码进 `X-Upstream-Status`） |
| SSE | ✅ | 清洗空 tool_calls 壳；上游 `data: {"error":…}` 转终端错误帧；只吐一个 `[DONE]` |
| 额度 | ✅ | 剩余百分比 → `used` 占比窗口；无订阅如实报「无有效订阅」 |

## 三、没移植（T3，明确不做）

| 源文件 | 内容 | 为什么不做 |
|---|---|---|
| `cookies.go` | 从桌面/浏览器 Chromium 罐里自动 adopt 登录态（DPAPI、sqlite 解密） | 平台相关、体积大；magpie 里用「粘贴登录态」达到同样效果。要做的话是独立一支 |
| `cookie_paste.go` | 粘贴一条 lane URL 后由页面内 fetch 完成兑换 | 与之等价的能力已由 `login.mjs` 的 cookie 方法覆盖 |
| `adopt.go` / `preserved_persist.go` | 启动时迁移旧 auth 文件、保留宿主字段 | 账号存储是 magpie 的职责 |
| `management.go` / `panel.html` | 管理面板、批量操作、面板内登录页 | magpie 没有面板 API；卡片 + 登录对话框已覆盖 |
| `host_bridge.go` | 与 CPA 宿主的 RPC 桥 | 不存在对应物：magpie 用钩子取代 |
| `cmd/probe` | 离线探针工具 | 开发期工具，不进包 |
| `config.go` 的 `cookie_paths` / `exchange_user_agent` | 配置项 | 前者属于未移植的 adopt 路径；后者是「passport 开始校验 UA 时」的逃生门，本包在 `mintCredential` 里保留了 `userAgent` 参数但没有暴露 UI |

## 四、实测依据（来自源仓库，非本次重测）

源仓库的注释记录了这些结论的实测时间与机器；本包沿用，未在本机复测：

- 两条通道的头部画像与 `X-Mimo-Source` 字符串（`docs/MIMO_AUTH.md §2/§5`，桌面 26.922.222056）
- sk 公共网关只认版本化 id（`mimo-v2.6-pro/flash`），裸别名 400（2026-09-27）
- `/user/usage` 的 `percent` 是**剩余**（`docs/MIMO_AUTH.md` 的 Hie() 解析 + 用户更正）
- P1 的 `nonce` 在实测机器上是 19 位裸数字（2026-09-24），按字符串解析会坏签名
- 裸 `serviceToken` 会 302，按 `userId→serviceToken→cUserId→<sid>_ph` 顺序才 200
- `/user/xiaomi/me` 不能当健康探针（对 chat 能过的请求也 302）

## 五、验证

```bash
node --test tests/mimo.test.mjs     # 23 条：形状、通道差异、模型改写、错误分级、SSE 清洗、额度、兑换解析
node scripts/check.mjs              # 导出/钩子/模型形状/authorize 不阻塞
```

真机联调（需要账号，未在本仓库里跑）：

1. **key 通道**：`platform.xiaomimimo.com` 建一个 key → 粘进来 → 选 `mimo-auto` 发一句话；
   预期上游收到 `model: "mimo-v2.6-pro"`、`X-Mimo-Source: mimocode-cli`。
2. **cookie 通道**：从浏览器复制 `account.xiaomi.com` 的 `passToken/userId/cUserId` → 粘贴；
   预期立刻兑换出 `serviceToken` 并保存；额度卡片显示 `余N% · 重置MM-DD`。
3. **失效路径**：把 cookie 通道的 `passToken` 改坏 → 应报「passToken 已被 passport 拒绝」，
   账号不会被标成正常；额度卡片应显示「无有效订阅」或额度读取失败，而不是 0%。

## 六、已知脆弱点

- 桌面客户端版本号 `26.922.222056` 写死在 `context.mjs`：上游收紧校验时要跟着改
  （改 `CLIENT_VERSION` 一处即可）。
- sk 通道的版本映射只覆盖 `mimo-pro`/`mimo-flash` 两个官方别名；上游新增别名时给它加一行，
  **不要**把映射写宽 —— 未映射的 id 原样透传才是对的。
- cookie 通道只支持 `sgp` / `cn` 两个 sid（`ru` / `in` 从未被观测到，拒绝瞎猜）。
---

## 2026-12 同步（mimo 0.2.18）

- 0.2.17 → 0.2.18 仅 `authfile.go` 回填 host-owned 字段（proxy_url/prefix/...），
  属 CPA 宿主面板字段；magpie 无对应宿主字段，协议层无变化。
