# FORK —— 来源、历史快照与边界

> **2026-12-18 现状**：cpa-multi-plugins 已**没有外部上游**，作者本人即维护者；
> 当前 magpie 插件以 `D:\Download games\cliproxyapi` 下的作者实现为准：
> `workbuddy-patched-source`（0.9.68）、`qoder-patched-source`（0.8.70）、
> `trae-patched-source`（0.12.86）、`zcode-patched-source`（0.4.5）、
> `_cpa_tmp\update-20261108\plugins-main\plugins\mimo`（0.2.18）。
> 下面记录的是 2026-11 初次移植时的历史快照，保留作为可追溯性凭据，不再作为“上游”对待。


本工作区是 `cpa-multi-plugins` 的**派生**：先把 Go 项目逐字复制进来当事实来源，
再把它的协议层移植成 magpie 插件。

## 快照

| | |
|---|---|
| 源路径 | `D:\Download games\cliproxyapi\_cpa_tmp\pr\cpa-multi-plugins` |
| 上游 | https://github.com/mmqz/cpa-multi-plugins |
| 提交 | `d5c0d012c098d32ba414b2d29b0e08361342ba1e` |
| 分支 | `fix/workbuddy-deepseek-harness` |
| 提交时间 | 2026-10-21 13:34:22 +0800 |
| 提交标题 | `fix(workbuddy): rewrite the DeepSeek Harness intro so the CN realm stops answering 11-128` |
| 复制时间 | 2026-11-20 |
| 落点 | `upstream/cpa-multi-plugins/` |
| 规模 | 449 文件 / 4.46 MB（不含 `.git`） |
| 许可 | MIT（`upstream/cpa-multi-plugins/LICENSE`，Copyright (c) 2026 mmqz） |

## 边界

1. **`upstream/**` 只读。** 任何人（包括 AI 执行者）不得修改、删除、移动其中任何文件。
   它是移植的可追溯性凭据：每个 `src/providers/*/docs/port/ 下的台账` 都用「文件 + 行号」引用它。
2. **源目录只读。** `D:\Download games\cliproxyapi` 整棵树在本任务中只被读取与复制，
   没有写入、删除或重命名。复制用 `robocopy /E /XD .git`，复制前后文件数与总字节数一致
   （449 / 4.46 MB），可作为未改动源侧的旁证。
3. **`.git` 未复制。** 保留提交号即可定位快照；把上游的 git 库嵌进 npm 包里没有意义。
   需要 diff 时按上表的提交号重新克隆。

## 与上游的关系

- 上游是 **Go + CPA 插件 ABI**（C-shared library，由 CLIProxyAPI 宿主加载）。
- 本包是 **Node + magpie 钩子**（`config` / `auth.*` / `provider.models`）。
- 上游负责「账号池、调度、重试、面板、签到活动」；这些在 magpie 里由宿主自己做，
  本包**不重写**它们。移植面与舍弃面写在 `docs/protocol.md` §一，逐 provider 的
  交割清单在各 `src/providers/*/docs/port/ 下的台账`。

## 跟踪上游

上游改动后要同步时，按 §一 的分工判断：协议事实变了（端点/头/签名/字段）→ 必须跟；
宿主侧机制变了（池/调度/面板）→ 与本包无关。`docs/port/ 下的台账` 里的行号引用会随上游漂移，
以「函数名」而非行号为准。