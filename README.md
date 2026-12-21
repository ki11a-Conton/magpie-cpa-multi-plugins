# magpie-cpa-multi-plugins

把 **cpa-multi-plugins**（作者自维护的 Go CLIProxyAPI 插件集合，已无外部上游）移植成 **magpie 供应商插件**。
一个包、五个供应商、五张卡：用各家自己的流程登录，然后像内置供应商一样在 magpie 里对话。

> 来源与边界见 [FORK.md](./FORK.md)；谁贡献了哪段协议见 [NOTICE.md](./NOTICE.md)；
> 移植规范（钩子契约、文件布局、交付分级）见 [docs/PORT-CONTRACT.md](./docs/PORT-CONTRACT.md)。

## 五个供应商

| 供应商 | provider id | 上游 | 登录方式 | 模型 |
|---|---|---|---|---|
| MiMo（小米） | `cpa-mimo` | api.xiaomimimo.com / 区域网关 | 小米账号 OAuth · 粘贴 API Key · 粘贴桌面登录态 | 3 |
| Qoder | `cpa-qoder` | qoder.com / qoder.cn | 设备码 ×2（CN/Intl）· PAT ×2 | 15 |
| Trae | `cpa-trae` | trae.cn / marscode（CN · SOLO · Intl） | OAuth ×3（按账号分 variant） | 20 + 实时目录 |
| CodeBuddy / WorkBuddy | `cpa-workbuddy` | copilot.tencent.com / workbuddy.ai / codebuddy.ai | OAuth ×3（按账号分 realm） | 16 + 实时目录 |
| ZCode | `cpa-zcode` | api.z.ai / open.bigmodel.cn | CLI OAuth ×2 → KeyResolver | 12 |

**每日签到 / 免费额度领取（0.2.0 新增）**：`cpa-zcode` 支持免费额度领取（活动/周末/Start Plan，
命中验证码活动时在本机 Edge 弹窗自动过码）；`cpa-workbuddy`（CN）与 `cpa-trae`（CN/SOLO）支持每日签到。
magpie 每天自动调一次，卡片上的「签到」按钮调同一个。详见 [FEATURES.md](./FEATURES.md)。

**0.6.16（2026-12-21）**：按作者当前源码重新对齐 workbuddy 0.9.68 / qoder 0.8.70 /
trae 0.12.87 / zai 0.4.5 / mimo 0.2.18 —— 新增 workbuddy onlyReasoning effort 默认、
qoder 10605 排队重试与 115 agent 限额、trae 缓存维度/可选本地应答缓存、zai 领取防风控护栏等。

每个供应商目录下有一份 `PORT.md`：逐文件对应（本目录 JS ↔ 源 `.go`）、T1 完成度、
**明确没移植的东西及理由**、实测依据、验证命令、已知脆弱点。那张表比这份 README 准确，
有分歧以 `PORT.md` 为准。

**为什么 id 带 `cpa-` 前缀**：社区已有 `@magpie-community/opencode-qoder-auth`（id `qoder` / `qoder-cn`）
这类同源插件。provider id 是登录态与用量历史的主键，撞 id 会让两边互相覆盖。加前缀 =
可以和社区插件装在同一台 magpie 上，各登各的。

## 装

```bash
magpie plugin add <本目录>
# 或从 git
magpie plugin add @cpa/cpa-multi-plugins
```

装完「供应商」里出现五张卡，各自有名字和图标；点 Open 选「加载」并启用你要的那几个。

## 它和 CPA 插件有什么不一样

CPA 插件住在 CLIProxyAPI 里，自己管账号池、调度、重试、面板、签到活动、管理 API。
magpie 自己就把这些做完了（轮询、故障转移、并发、登录 UI、额度卡片、路由排序），
插件只需要**单账号适配层**。所以这次移植的是：

- ✅ 协议层：端点、请求头、请求体编解码、SSE 帧形状、签名（Qoder 的 COSY / ZCode 的 V4 Ed25519+PoW /
  Trae 的 PKCE + 设备身份）、登录流程、额度接口、模型目录、错误码分类
- ❌ 不重写：账号池、跨账号调度、重试策略、面板 HTML、管理 API、活动领取、错峰票务

判断标准很简单：**协议事实变了要跟，宿主侧机制变了与我们无关。**

## 结构

```
index.mjs                 只装配：五个具名导出，一个都不多（宿主靠导出名认插件）
scripts/
  check.mjs               形状门：导出 / 九钩子 / config 模型 / authorize 不阻塞
  verify.mjs              把五个插件的声明逐项打出来 + 校验 registry-entry
  make-icons.mjs          生成内置图标（base64 PNG）并写回 package.json
src/core/                 共享内核（谁都别绕过）
  errors.mjs              错误三级分流：模型级 403/404 · 登录级 401 · 上游 5xx 吸收成 503
  quota.mjs               额度窗口构造器：五类「写错不报错」直接 throw
  sse.mjs                 SSE 读写：解析、重发、非流折叠、pass-through 不读流
  models.mjs              两套模型形状（config 用 modalities/tool_call，provider.models 用 capabilities/toolcall）
  config.mjs              模型表合并：用户改过的字段优先，只补缺
  refresh-lock.mjs        一次性 refresh_token 单飞 + 短回放
  store.mjs               账号级落盘（文件名带账号、原子写、可用 CPA_MULTI_CACHE_DIR 重定向）
  account-name.mjs        accountId 是名字，uid 是身份
  icons.mjs / http.mjs / plugin.mjs   图标 / 请求原语 / definePlugin 装配工厂
src/providers/<id>/       一个 provider 一套：context / login / refresh / loader / usage / models / PORT.md
upstream/cpa-multi-plugins/   历史 Go 快照（只读，含它自己的 LICENSE；当前源已由作者自维护）
```

`index.mjs` 逐行写导出，不用循环生成 —— 导出名是宿主认插件的唯一凭据，循环生成的名字
在静态分析和「到底装了几个供应商」的排查里都是看不见的。

## 五条会静默出错的铁律

1. **`config.models` 必须有内容** —— 没人登录时它是模型列表的唯一来源，空了就是「装上但 0 models」。
2. **`authorize()` 不许等用户** —— 等用户、等轮询一律挪进 `callback()`；在本机出一次**有上限的**
   服务器握手是允许的（ZCode 拿授权 URL、Trae 拿 login guidance），但必须留痕说明最坏情况。
3. **`refresh` 是合并语义** —— 只返回新字段会覆盖掉旧的；一次性 refresh_token 必须串行。
4. **`loader.fetch` 不许读流** —— 读了就是「只有第一段就结束」；要改就换 body，并去掉
   `content-length` / `content-encoding`。
5. **模型级错误不许用 401** —— 401 会让宿主把每个账号都标成登录失效；模型不可用是 403/404。

字段级契约见 [docs/PORT-CONTRACT.md](./docs/PORT-CONTRACT.md)。

## 自己验

```bash
node --test              # 393 条：形状 + 语义，全程不出网、只写临时目录
node scripts/check.mjs   # 形状门（退出 0 才算过）
node scripts/verify.mjs  # 五个插件/五个 provider/registry-entry 一致性
```

`check.mjs` 查「形状」，`node --test` 查「语义」（错误分级、额度百分比、SSE 清洗、
通道头差异、签名、兑换解析）。两个都过才算能交付。

## 已知边界

- **非官方插件**：接口随时可能变。每个 `PORT.md` 写了结论的实测日期与出处；上游收紧时
  先看那份文件的「已知脆弱点」。
- **没有面板**：CPA 的 `panel.html`（签到、活动、批量管理）没有移植 —— 那是宿主侧的东西，
  magpie 的卡片已经承担了「登录态 + 额度 + 模型」三件事。
- **图标是本包自绘的**（五个形状 + 五个颜色），不是厂商 logo：被移植的插件引用了一个图标仓库，
  但里面只有两个文件（`Trae.png` 是死链），卡片上挂 404 比挂自绘标记更糟。
- **一处已批准的契约偏离**：`cpa-zcode` 的 `authorize()` 里有一次 5s 上限的服务端握手 ——
  授权 URL 带一次性 flow 标识，协议里没有客户端可拼装的入口，不出这次网这个登录方式只能删掉。
  最坏情况（网络不可达且宿主持锁 → 最多阻塞 5s 后返回可重试对象）与退回粘贴回调的触发条件
  写在 `src/providers/zcode/PORT.md` §七。其余四个 provider 的 `authorize()` 都是毫秒级：
  Trae 改成先开本机落地页 `/start`、后台取地址再 302 到厂商页；Qoder/MiMo 的 URL 全本地拼装。
- **真机联调不在仓库里**：所有登录都需要真实账号。仓库内测试只验请求形状与错误分流
  （登录测试用真回环监听 + 假 HTTP），真机步骤写在各 `PORT.md`。

## 许可

MIT。协议层最初移植自 MIT 的 `mmqz/cpa-multi-plugins`（历史快照与许可见 `upstream/cpa-multi-plugins/LICENSE`）；
当前实现已由作者自维护的 cpa-multi-plugins 同步更新（已无外部上游），
工程模式参考 MIT 的 magpie 插件模板与 magpie-community 插件，逐条列在 [NOTICE.md](./NOTICE.md)。