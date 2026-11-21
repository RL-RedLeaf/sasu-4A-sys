# 第 3 个试点：jbg admin（揭榜挂帅·后台）适配方案

> 上级文档：[Phase1出口清单](Phase1出口清单.md) §2.3 ｜ 关联章节：[参考系统盘点（内部）](参考系统盘点（内部）.md) §3/§4、[05 统一接入规范](phase0/05-统一接入规范（草案）.md) §3、[登录与账号设计](登录与账号设计.md)
> 版本：v0.1（供决策，未实现）｜ 日期：2026-11-21
> 来源：旧平台参考包白名单只读（`src/jbg/admin.py`、`src/egate/auth.py`、`src/common/{guard,session}.py`、`scripts/db/schema_egate.sql`、应用开发与接入指南、部署与运维手册）。全文已脱敏，不含真实姓名、手机号、口令、IP、域名。
> **本文只是方案，供用户/学校三选一决策；未写任何旧应用改造代码，未注册新 client。**

---

## 1. 现状（为什么它是代价最小的候选）

jbg admin（旧端口 30013）是旧平台里认证面最小的真实业务应用：

- FastAPI 单文件（`src/jbg/admin.py`，178 行），**4 个业务路由全部走同一个守卫**：`guard.require(request, ["teacher","admin"])`——`/`（任务管理页）、`POST /api/tasks`、`DELETE /api/tasks/{id}`、`GET /signups`（报名查询）；
- 数据读写全部经 datahub 统一 API（`X-Internal-Token` 服务间凭据），不直连数据库；
- 登出仅两个端点：`/logout`（302 回门户统一登出）+ `/health`；无独立会话、无本地口令；
- 用户面只有教师/管理员（学生侧走免登录的前台 30011，与本方案无关）。

旧认证链路（脱敏）：

| 环节 | 现状 |
|---|---|
| 登录 | egate 门户登录页（手机号或姓名 + bcrypt 口令） |
| 会话 | `sasid` Cookie（32 字节随机串，HttpOnly，12h）→ egate `sso_session` 表 |
| 校验 | 应用每请求携 `sasid` 调 egate `/api/auth/verify` 换 `{username, display_name, role, identity_id,…}` |
| 多身份 | egate `/switch` 选身份，直接改写会话行的 `identity_id` |
| 登出 | egate 置 `revoked=TRUE` + 隐藏 iframe 广播各应用 `/sso/logout` 清 Cookie（浏览器行为，不可验收量化） |
| 权威 | **egate 是会话权威**；Casdoor 只是身份源容器，业务应用不走其协议 |

## 2. 目标形态

- jbg admin 作为标准 OIDC **confidential client** 接 Keycloak：授权码 + PKCE(S256) + nonce；
- 本地会话 Cookie（HttpOnly + SameSite=Lax + Secure[HTTPS 时]），**TTL 30 分钟**；
- 身份**只按 `sub`（= person_id）映射**：首次登录按 `sub` 查本地用户映射表，未命中则拒绝（准入名单语义，与站点 `sso_access` 同构；**不自动建号**，由管理端导入映射）；
- 角色不再取自 token/会话字符串，而是映射表里的站点侧角色（teacher→TEACHER、admin→ADMIN）；Keycloak 只认证、不发角色（与站点试点同一边界）；
- 数据层 `owner` 字段从旧 `username`（工号/手机号/钉钉 UserID 兜底）改为 `person_id`，历史记录保留原值不回填（只读兼容）。

参照实现：`sasu-pilot-demo`（第 2 个试点，Node 零依赖）已验证授权码+PKCE+BC logout 全链路与 8/8 矩阵；jbg admin 照搬同一套校验口径（05 §3.3）。

## 3. 核心冲突与处理

### 3.1 双会话权威并存期

冲突：旧 egate `sso_session` 与 Keycloak 都想当权威。**原则：Keycloak 是唯一会话权威**（README 决策 11），绝不出现"两边都认"。

并存期策略（按应用逐个切换，门户黄页逐卡换链接）：

1. **切换前**：jbg admin 只认 sasid；
2. **切换**：jbg admin 的 4 个路由守卫一次性替换为 OIDC 重定向 + 本地会话校验；`sasid` Cookie 立即不再被该应用读取（Keycloak 登录页不认 sasid，用户自然重新认证一次）；
3. **切换后**：旧 sasid 对 jbg admin 失效，但 egate 其余应用不受影响（egate 权威只服务未切换应用，逐个退役）。

不做"双 Cookie 兼容期"——那等于承认两个权威，回归旧平台模型（硬约束：sasid 模型不得进入新代码）。

### 3.2 登出升级：iframe 广播 → L1 + L3

| 层级 | 旧 | 新 |
|---|---|---|
| L1 | `/logout` 302 回门户 | 删本地会话 + 清 Cookie + 302 Keycloak `end_session`（带 `id_token_hint`，`Cache-Control: no-store`） |
| L3 | egate 置 revoked + iframe 清 Cookie（不可验收） | Keycloak backchannel logout → jbg admin `POST /backchannel-logout`，按 05 §3.3 校验（RS256/JWKS、iss、aud、exp/iat/nbf、events、拒 nonce、jti 幂等、sid/sub 至少其一）并删本地会话 |
| 验收口径 | "已支持单点登出"（不可证伪） | **T_res ≤5 秒实测**（脚本化 Cookie 罐观测，与站点/demo 同口径） |

### 3.3 数据锚点

身份只按 `sub`=person_id 关联；不迁姓名登录、不迁家长二合一、不用手机号当锚点（编码硬约束）。旧 `identity_credential` 的手机号/姓名凭据**不迁移**——教师/管理员的登录凭据在 Keycloak（broker SPI 经钉钉或密码），jbg admin 侧只存 `person_id → 角色` 映射。

## 4. 迁移映射

| 旧 | 新 | 说明 |
|---|---|---|
| `identity.id`（自增） | `person_id`（UUIDv7） | 按"钉钉 userId 四位组"或"手机号 hash"匹配导入（导入期同手机号归并同一 person 的唯一例外仍适用，留 `source_batch_id` 与人工复核） |
| `role`（admin/teacher 全局单值） | persona（staff）+ 映射表角色 | 教师兼管理员的旧写法（role=admin）映射为 TEACHER 或 ADMIN，按映射表人工定 |
| `identity_credential`（手机号/姓名） | 不迁移 | 登录走 Keycloak；手机号只做导入期匹配，不进新代码 |
| 学生 | **不动** | 学生本地登录（前台免登录 + 站点 stu_pilot 本地账号）不在本方案范围 |
| datahub `X-Internal-Token` | 保留，Phase 2 换新平台 internal token | 服务间凭据与用户认证无关，不阻塞本试点 |

## 5. 工作量与依赖

| 项 | 内容 | 量级 |
|---|---|---|
| 代码 | 新增 OIDC client 层（约等于 sasu-pilot-demo 的 1/1.5 倍，Python/FastAPI 版）：/login、/callback、/logout、/backchannel-logout + 4 路由守卫替换 | 2–3 人日（含测试） |
| 测试 | 离线单测（mock JWKS，仿 demo 20 条）+ 脚本化 e2e（复用 4A 站点 e2e 模式）+ 浏览器矩阵 | 1–2 人日 |
| Keycloak | realm 增 1 个 confidential client（占位符 secret，与 task-system/pilot-demo 同款） | 0.5 人日 |
| 运行环境 | **旧平台 Python 3.12 venv 未在本机验证**（旧平台部署在另一台机器）：先在本机起 datahub+jbg admin 空栈验证 /health，再谈改造 | 0.5–1 人日（有失败风险） |
| 端口 | 旧 30013；新链路建议沿用（localhost 联调）+ Keycloak 用独立端口（8092 模式） | — |
| 测试账号 | 全虚构：教师 138****0041（staff persona + 映射表 TEACHER）、管理员 138****0042（ADMIN）、无映射 138****0043（应被拒） | — |
| egate 改造 | **不需要**：jbg admin 摘出后 egate 其他应用照旧；黄页卡片链接由门户侧另行换（非本方案阻塞项） | 0 |

依赖边界：本试点**不触发** CAS 门面（无 CAS 系统）、不需要 nginx/新中间件、不需要微信/钉钉新权限（登录走 Keycloak 已有通道）。

## 6. 验收标准（与 Phase 1 出口同口径）

- [ ] 脚本化 e2e 矩阵（登录/身份显示/映射名单三态/重复登录/动作 A 踢人 T_res/L1 登出/BC jti 幂等）全 PASS；
- [ ] 动作 A 踢人 **T_res ≤5 秒**（实测数字入出口清单，不接受"已支持"）；
- [ ] L3 backchannel 在真实 KC→jbg 链路落 jti 回执；
- [ ] 无映射 person 登录被拒且不建本地记录；
- [ ] 回滚方案：jbg admin 容器/目录保留旧版本包，切回 = 恢复旧入口 + egate 黄页链接还原（10 分钟内可回退）；Keycloak 侧 client 停用即可，不影响其他应用。

## 7. 决策点（三选一）

| 选项 | 含义 | 影响 |
|---|---|---|
| **A. 批准改造**（本方案） | jbg admin 作为 Phase 1 第 3 个试点，按 §5 工作量排期 | Phase 1 出口"3 个试点"完整达成；需先验证本机 Python 环境可起旧栈 |
| B. 改用网关代理 | 不改 jbg admin，Phase 2 零信任网关 header 注入（L4 ≤30 秒） | 第 3 试点缺口保留；登出承诺降级，多一个 Phase 2 组件 |
| C. 降级为 Phase 2 | Phase 1 以"2 个真实试点 + 1 个候选方案"收口，出口清单如实标注 | 最快收口；"3 个试点"出口项留缺口待 Phase 2 |

> 按 [Phase1出口清单](Phase1出口清单.md) §2.3 当前口径：**第 3 个试点未完成、Phase 1 不出口**，直到用户/学校在 A/B/C 中做出选择。
