# 代码审查报告（2026-11-20）

这次审查由 **3 个子代理并行 + Lead 横切 + 本机真机只读取证** 完成。所有发现均为**离线可证明**的逻辑/形状 bug；协议版本类存疑单列「需真机验证」，不计为 bug。

**验证**：`node --test` = **271 / 271 / 0**（新增 53 条回归测试，每条修复前均观察到预期失败）。`node scripts/check.mjs` 通过。

---

## 审查分工

| 子代理 | 范围 | 交付 |
|---|---|---|
| A（audit-qoder） | `src/providers/qoder/**` | P0×1、P1×7、P2×4 |
| B（audit-trae-workbuddy） | `src/providers/trae/**`、`src/providers/workbuddy/**` | P1×11、P2×4 |
| C（audit-zcode-mimo-core） | `src/providers/zcode/**`、`src/providers/mimo/**` + core 横切 | P0×1、P1×6、P2×4 + core P2×1 |
| Lead | core 横切、本机 `/v1/magpie/quotas` 实测、GET+body 实证、修复整合 | core sleep 修复、全量验证 |

本机真机只读取证（未改任何配置）：
- magpie **0.1.2336** 正在运行（`127.0.0.1:3425`），`/v1/magpie/quotas` 实测 CodeArts `166.22/4600×100=3.613%`，与 core 的 `used=amount/limit×100` 公式一致。
- `node v24.14.0` 实测 `fetch(GET, body)` 必抛 `TypeError: Request with GET/HEAD method cannot have body`。

---

## P0（致命，provider 不可用）

### qoder：COSY 签名以 `.undefined` 结尾
- **位置**：`src/providers/qoder/protocol.mjs:296-310`
- **问题**：`cosyHeaders` 从 `cosyBearer()` 解构不存在的 `sig`（`cosyBearer` 返回 `{bearer,date,payloadB64,pathSig}`，无 `sig`），`authorization` 拼成 `Bearer COSY.<payload>.undefined`。**所有 qoder 请求签名无效**。
- **修复**：直接使用 `cosyBearer` 返回的完整 `bearer`。新增独立 MD5 重算回归。

### mimo：真登录失效被降级成模型级 403
- **位置**：`src/providers/mimo/loader.mjs:143-164,234-270`
- **问题**：`failureResponse` 把 `cls.signIn`、cookie 重铸失败、重试仍 401 全做成 `modelError(403,"signed_out")`。宿主只搁置模型，**不标记账号重登**，用户看到「模型不可用」而非「请重新登录」。
- **修复**：新增 `signInFailure()` 返回 **401 + `sign_in_error/signed_out` + sign-in 字样**（宿主据此只标记这个账号）；cookie 两处先识别「401 但 body 是模型」仍返回 403。

---

## P1（功能缺失/错误）

### qoder
1. **模型目录 GET+body 必抛**（`models.mjs`）：Node 不允许 GET body，实时目录永远降级。新增 provider 私有 `node:http/https` helper 真正写出 GET body。
2. **快照跨账号/跨区域共享**（`models.mjs`）：A 账号目录可喂给 B/未登录。改按 region+uid 分快照，无 uid 用 access 指纹。
3. **Intl 模型条目写 CN gateway**（`models.mjs`）：`provider.api` 固定 CN。按 region 生成 api.url。
4. **流式 `[DONE]` 直接 return 绕过 empty-stream guard**（`loader.mjs`）：仅 DONE 会假成功。改 break，结束后统一查 sawPayload。
5. **非流式无 empty-stream 检查**（`loader.mjs`）：零 payload 伪造 200 空 completion。返回 503。
6. **续期锁键只有 uid**（`refresh.mjs`）：CN/Intl 共享 60s 回放，可能跨区回 token。键改 region|identity。
7. **专用/组织池 aside+amount/limit 触发 QuotaShapeError**（`usage.mjs`）：正常含资源包响应让整张额度卡失败。改 aside textOnly 展示。

### mimo
1. **serviceLogin 401/3xx 变 503**（`exchange.mjs`）：改 `PassTokenExpired`；缺 passToken 时不再错误出网。
2. **无 uid 账号共享 serviceToken**（`mint-cache.mjs`）：`uid??sid` 导致跨账号串票。改只用 uid，无 uid 不缓存。
3. **未铸票时发账号域 Cookie 给上游**（`context.mjs`）：违反 Go 隐私边界。无 serviceToken 返回空 Cookie 头。

### zcode
1. **登录只读 `data.token`**（`login.mjs`）：真实形状（access_token/accessToken/data.data 嵌套）误报没 token。补齐全部已观测形状。
2. **账务 URL 漏 `/api/v1`**（`usage.mjs`）：改用 `ZCODE_API`，路径 `/api/v1/zcode-plan/billing/balance`。
3. **任何 401 都 signInExpired**（`loader.mjs`）：`401 unsupported model` 错杀账号。仅 `!cls.modelLevel` 时登出。

### trae
1. **GetUserInfo 错用 Authorization 且漏 ScreenName**（`login.mjs`）：改 Go 的 `X-Cloudide-Token`，补 `ScreenName/screenName`。
2. **machine_id/trace_id 错用 32hex**（`util.mjs`）：改 RFC4122 UUID v4；Intl DeviceName 错 CPASOLO→CPAINTL，DeviceBrand 错 83DG→Microsoft。
3. **漏 authCodeInfo/authorization_code**（`login.mjs`）：原始 userInfo JSON 不能兜底 uid/ScreenName。已兼容。
4. **Intl 续期误用 `/trae` 路径**（`refresh.mjs`）：改 Go 的 `/cloudide/.../ExchangeToken`。
5. **非流式 tool_calls 直接 append 分片**（`solosse.mjs`）：按 index 合并参数/标量。
6. **快照按 variant 共享**（`models.mjs`）：A 账号模型泄给 B。改 variant+uid 隔离。
7. **Uint8Array body 使 model/stream 判定失效**（`loader.mjs`）：先 UTF-8 解码。

### workbuddy
1. **工具名被后片覆盖、stop 与 tool_calls 矛盾**（`stream.mjs`）：拼接分片名/参数，修 finish_reason，空壳仍 empty_stream。
2. **402 未转 sign-in**（`errors.mjs`）：改 401 + `sign_in_expired`。
3. **6004 无重置时刻时不登记**（`errors.mjs`）：补 60s 默认封窗。
4. **快照按 provider 共享**（`models.mjs`）：改 realm+uid 隔离。
5. **Uint8Array body 判定失效**（`loader.mjs`）：先 UTF-8 解码。

---

## P2（边界/健壮性）

- **qoder**：非流聚合 tool name 覆盖→累加；drt- 缺新 refresh_token 回写旧的→报错；jrt- 200 空/畸形不触发 PAT 兜底→修复；`enable!==false` 把缺字段当启用→严格 `enable===true`。
- **mimo**：有 resetDate 无 percent 时构造唯一 textOnly 窗口必抛 QuotaShapeError→返回 `windows:[]+error`。
- **zcode**：BigModel copy 业务码非 0 异常逃逸→捕获回退裸 key；poll 网络异常中断登录→pending，failed 立即报错；第二次 VERIFY 裸发误删 x-session-id→保留 session trace。
- **trae**：SOLO 漏 `hide_saas_login=true`；Intl metadata region/apiHost 改 Go 的 US-East/api.marscode.com。
- **workbuddy**：无 data 的 `event:error` 被丢弃→进入 onError；CLI `/v3/config` 探测缺 X-IDE-* →补齐；usage 同 uid 跨 realm 共用缓存→键加 region。
- **core**：`http.sleep` 只监听未来 abort，pre-aborted 仍完整等待→入口加 `if (signal?.aborted) return Promise.resolve()`（Lead 修，+2 回归）。

---

## 复核未发现 bug（重点）

- COSY：`machineId=md5("machine:"+uid)`、身份 9 字段、会话键 region|uid|tokenFingerprint、`clientip=169.254.198.161`（与 Go 一致）。
- zcode：HKDF/GCM/PoW/Ed25519 常量与算法、`Authorization:{apiKeyId}.{apiKeySecret}`（无 Bearer）、`edSign(null,...)`。
- trae：`buildVerificationUri` 参数顺序与不编码 callback、`normalizeExpiry` 阈值、refresh 合并语义、Volcengine 短路。
- workbuddy：payload 单 pass、plan_item 常规累积拆增量、11102/11115/11128/WAF/5xx 分流。
- core：quota.used 百分比（与本机 quotas 实测一致）、headerSafe 全 ASCII、sse 跨 chunk `\r\n`/`[DONE]`、store 原子写、mergeModels 用户优先。

## 需真机验证（不算 bug）

| 项 | 说明 |
|---|---|
| COSY 版本代际 | 本移植按 Go `0.1.43/clientType 5`；社区活跃版用 `1.1.69/clientType 10`。哪代是活的只能真机判。 |
| `cosy-clientip` | 与 Go 一致硬编码 `169.254.198.161`，但社区聊天路径会删除该头。 |
| Trae Intl USTTP | `userTag` 候选重排仍是 docs/port/ 下的台账 声明的未移植项。 |
| plan_item 累积 | 若允许「后建 item 已输出后再增长早先 item」，源与 JS 的 append-only 都需真实事件序列判定。 |
| 全部登录/聊天端到端 | 本机无这五个 provider 的账号，OAuth/STS/V4/COSY 与上游接受度未验证。 |

---

## 结论

本次审查共修复 **P0×2、P1×24、P2×13**（含 core×1），全部离线可证明。`node --test` 从 218 涨到 **271**（+53 回归），3 次全量稳定。

**仍未改变的事实**：所有验证都是离线的。真机首次登录/对话仍可能因上游接口变动而失败——那不是这些 bug，需要按各 `docs/port/ 下的台账` 的「已知脆弱点」逐条对。