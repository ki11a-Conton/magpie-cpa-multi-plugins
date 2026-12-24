# magpie-cpa-multi-plugins

把 **cpa-multi-plugins**（作者自维护的 Go CLIProxyAPI 插件集合）移植成 **magpie 供应商插件**。
一个包、五个供应商、五张卡：用各家自己的流程登录，然后像内置供应商一样在 magpie 里对话。

来源与边界见 [docs/fork.md](./docs/fork.md)；贡献与许可见 [NOTICE.md](./NOTICE.md)；
协议事实（端点、头、签名、错误码、版本常量）集中在 [docs/protocol.md](./docs/protocol.md)，
逐文件移植台账见 [docs/port/](./docs/port/)，反代经验见 [docs/fandai.md](./docs/fandai.md)，
版本改动见 [CHANGELOG.md](./CHANGELOG.md)。

## 五个供应商

| 供应商 | provider id | 上游 | 登录方式 | 模型 |
|---|---|---|---|---|
| MiMo（小米） | `cpa-mimo` | api.xiaomimimo.com / 区域网关 | 小米账号 OAuth · 粘贴 API Key · 粘贴桌面登录态 | 3 |
| Qoder | `cpa-qoder` | qoder.com / qoder.cn | 设备码 ×2（CN/Intl）· PAT ×2 | 15 |
| Trae | `cpa-trae` | trae.cn / marscode（CN · SOLO · Intl） | OAuth ×3（按账号分 variant） | 20 + 实时目录 |
| CodeBuddy / WorkBuddy | `cpa-workbuddy` | copilot.tencent.com / workbuddy.ai / codebuddy.ai | OAuth ×3（按账号分 realm） | 16 + 实时目录 |
| Z.ai | `cpa-zai` | api.z.ai / open.bigmodel.cn | CLI OAuth ×2 → KeyResolver | 12 |

每日签到 / 免费额度领取：`cpa-zai` 支持免费额度领取（Start Plan 等，命中验证码活动时本机 Edge 弹窗过码）；
`cpa-workbuddy`（CN）与 `cpa-trae`（CN/SOLO）支持每日签到。magpie 每天自动调一次，卡片上的「签到」按钮调同一个。

## 装

```bash
magpie plugin add <本目录>
```

装完「供应商」里出现五张卡。每个 provider 的具体证据与已知脆弱点见 `docs/port/<id>.md`。

## 结构

```
index.mjs                 五个具名导出（每个 *Plugin = 一张卡）
src/core/                 共享内核（错误分级、额度构造器、SSE、模型形状、账号落盘等）
src/providers/<id>/       单账号适配层：context / login / refresh / loader / usage / models
docs/protocol.md          协议事实（端点、头、签名、错误码、版本）
docs/port/<id>.md         逐文件移植台账与已知脆弱点
docs/fandai.md            反代经验
CHANGELOG.md              版本改动与实测证据
```

## 自己验

```bash
node --test              # 全量单测（不出网、只写临时目录）
node scripts/check.mjs   # 形状门
node scripts/verify.mjs  # 五个插件/五个 provider/registry-entry 一致性
```

## 已知边界

- 非官方插件：接口随时可能变，上游收紧时先看 `docs/port/*.md` 的已知脆弱点与 `docs/protocol.md` 的证据。
- 没有面板：CPA 的 panel/管理 API/跨账号调度由 magpie 宿主承担；插件只做单账号适配。
- `cpa-zai` 的 `authorize()` 有一次 5s 上限的服务端握手（授权 URL 带一次性 flow 标识），
  最坏情况最多阻塞 5s 后返回可重试对象；其余 provider 的 `authorize()` 是毫秒级（见各 port 文档）。
- 真机联调不在仓库里；测试全用假 fetch。

## 许可

MIT。协议层最初移植自 MIT 的 `mmqz/cpa-multi-plugins`（历史快照与许可见 `upstream/cpa-multi-plugins/LICENSE`）；
当前实现已由作者自维护的 cpa-multi-plugins 同步更新，工程模式参考 MIT 的 magpie 插件模板与 magpie-community 插件，
逐条列在 [NOTICE.md](./NOTICE.md)。
