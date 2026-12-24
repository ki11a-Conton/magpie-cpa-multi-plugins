# NOTICE

本包是把 **Go 写的 CLIProxyAPI 插件**移植成 **magpie 供应商插件**。协议、端点、请求头常量
来自下列以 MIT 发布的项目；JS 实现按 magpie 的钩子形状重写，但**没有重新发明协议**。

## 1. 被移植的源（本包的由来）

> **2026-12-18 更新**：cpa-multi-plugins 现已没有外部上游，作者本人维护当前实现；
> 本包 0.5.0 按作者最新源码（workbuddy 0.9.68 / qoder 0.8.70 / trae 0.12.86 / zai 0.4.5 /
> mimo 0.2.18）同步。下文保留最初的 MIT 归属与历史来源记录。

### mmqz/cpa-multi-plugins

- 仓库：https://github.com/mmqz/cpa-multi-plugins
- 许可：MIT，Copyright (c) 2026 mmqz
- 位置：`upstream/cpa-multi-plugins/`（逐字复制，**只读**，见 `docs/fork.md` 记录的提交）
- 用途：五个供应商（mimo / qoder / trae / workbuddy / zcode）的**全部协议事实** ——
  端点、请求头、请求体编解码、SSE 帧形状、登录流程、额度接口、模型目录、错误码分类。
  每个 provider 目录下的 `docs/port/ 下的台账` 逐条写明「哪段 JS 对应哪个 .go 文件」。
- 该仓库自己的上游出处（它 README 的 §Protocol Sources 列了完整链条，这里只记一级）：
  Sliverkiss/traework2api、Sliverkiss/cpa-plugin、OmniRoute、9router、cockpit-tools、
  TriDefender/zcode-api、zai-org/ZCode、router-for-me/CLIProxyAPI（插件 SDK/ABI）。

### router-for-me/CLIProxyAPI

- 许可：MIT
- 用途：源插件所依赖的 CPA 插件 ABI 定义（`pluginapi` / `pluginabi`）。
  **本包不使用该 ABI** —— magpie 的钩子取代了它，这里仅记录来源。

## 2. 工程模式（形状与规矩，不是协议）

### magpie-marvis-free

- 仓库：https://github.com/yetone/magpie（插件模板与文档）
- 许可：MIT
- 吸收内容：
  - `src/quota.mjs`：额度窗口的**五类静默失败变成 throw** 的构造器（`used` 是百分比、
    `amount`+`limit` 自动推算、钱包型与 textOnly 的互斥、时间必须 ISO）——
    本包 `src/core/quota.mjs` 按其语义重写
  - `src/hooks/config.mjs`：`config.models` 的「用户字段优先、只补缺」合并规则 ——
    本包 `src/core/config.mjs`
  - `src/hooks/loader.mjs`：`loader` 返回 `{baseURL, apiKey, headers, fetch}`、错误三级分流、
    非 ASCII 头必须编码 —— 本包 `src/core/errors.mjs`、`src/core/sse.mjs`
  - `src/refresh-lock.mjs`：一次性 refresh_token 的单飞 + 短回放 —— 本包 `src/core/refresh-lock.mjs`
  - `AGENTS.md` / `HOOKS.md`：钩子契约的字段级说明（本包 `docs/protocol.md` 的引用源）

### magpie-community/plugins（qoder / workbuddy / trae / mimocode 等包）

- 仓库：https://github.com/magpie-community/plugins
- 许可：MIT
- 用途：多供应商单包的形态参考（一个具名导出 = 一个供应商）；以及
  **CPA → magpie 已有先例**的证据（`packages/qoder/index.mjs` 带 `LICENSE-CLIProxyAPI`，
  头注释写明 ported from CLIProxyAPI）。
- **2026-12-18 的额度与图标同步**（按用户要求对照社区实现）：
  - `@magpie-community/opencode-workbuddy-auth@0.2.75`（`packages/workbuddy`）：
    `usage` 改用 `/billing/meter/get-user-resource-summary`（无 `/v2` 前缀），
    对齐 meter 请求头（`User-Agent: WorkBuddy/<app>`、`X-Product: SaaS`、
    `X-IDE-Type: WorkBuddy`、`X-User-Id` / `X-Domain` / 企业头），
    按 `CreditGroups` 拆 `Credits` / `Extra credits` / `Total credits`，并保留
    `packages` 的无上限 prepaid 钱包窗口与企业 `get-enterprise-user-usage` 兜底；
    旧 `/v2/billing/meter/get-user-resource` 保留为降级路径。
  - `@magpie-community/opencode-trae-auth@0.2.76`（`packages/trae`）：
    `ide_user_ent_usage` 请求体改为 `{require_usage:true, req_source:0}`；
    额度窗口增加 `free`、`resetsAt`、`runsOutAt`/`runsOut`（按包里最早到期时间）；
    4011 限流统一映射为 HTTP 429 `rate_limit_error`（此前误报为 400/登录失败）。
  - `packages/zai`（社区 zai 插件，当前源码在 magpie-community/plugins）：
    2026-12-18 起，当 `/api_keys/copy` 返回 403/404（「接口不存在」）时，
    改用 `POST …/api_keys/{apiKeyId}/access_tokens` 的 project access token
    （`clientType:"zcode"`、`clientVersion`、`expiresAt/expiresIn`，提前 2 分钟续期），
    与 z.ai CLI 4.0「删除 Copy Secret」一致；本包 login/refresh/loader 按其语义重写。
  - `packages/trae`（社区 trae 插件）：
    2026-12-18 起，Trae CN 的 `x-device-id` / `x-machine-id` 形状按该包的实测结论
    改为「15 位数字 + 64 位 hex」（其 0.2.71 变更；旧 16/32 会被模型服务答
    流内 code 4011），并在 4011 时用按账号稳定派生的设备重试一次。
  - 图标取自 magpie 自身的内置图标资源（yetone/magpie `internal/gui/assets/icons/`，
    MIT；与 magpie-community marketplace 的图标名 `workbuddy-color` / `trae` /
    `qoder` / `mimocode` / `zai` 对应）：源 SVG 存于 `docs/community-icons/`，
    由 `scripts/make-icons.mjs` 内嵌为 data URI（magpie 的 `auth.icon` 只收
    `data:` / https，不能直接用内置名字符串）。
  - 本包为**零依赖 JavaScript 重写**，未复制社区包的构建产物；协议与口径来源以
    上述版本为参考（见 `docs/features.md` 0.6.0）。

## 3. 边界

- 本包**不是**厂商官方产物，接口随时可能变；`docs/port/ 下的台账` 里写明每处结论的来源与实测日期。
- 上游 Go 仓库的许可正文见 `upstream/cpa-multi-plugins/LICENSE`，逐字保留。
- 本包自身以 MIT 发布，正文见 `LICENSE`。