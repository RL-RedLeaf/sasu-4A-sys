# 第 3 个试点：jbg admin spike 结果

> 上级文档：[Phase1出口清单](Phase1出口清单.md) §2.3 ｜ 关联：[第3试点-jbg-admin适配方案](第3试点-jbg-admin适配方案.md)、[参考系统盘点（内部）](参考系统盘点（内部）.md)
> 版本：v0.1 ｜ 日期：2026-11-22
> 性质：**限时 spike（技术可行性验证）**——用 Node 最小重建"揭榜挂帅·后台"的认证壳，不接 datahub、不接真实业务数据、不修改旧平台运行实例。全文脱敏。

---

## 1. 结论

| 项 | 结论 |
|---|---|
| 旧应用认证壳能否按标准 OIDC 改造 | **可行**（8/8 矩阵全过，含 3 轮动作 A T_res） |
| 单会话动作 A T_res | **0.62 / 0.12 / 0.13 秒**（3 轮 ≤5s 达标；受已知 dev/H2 多会话限制约束，见下） |
| 未映射 sub 准入 | 403 拒绝且不建本地会话（与站点 `sso_access` 同构） |
| L1 登出 | 清本地会话 + end_session（id_token_hint + no-store）PASS |
| L3 backchain logout | 05 §3.3 全口径（含拒 nonce、jti 幂等、sid 精确删除），离线 18 条 + 在线矩阵 PASS |
| 是否建议正式改造 | **建议批准（方案 A）**，改造量与适配方案 §5 估计一致；prod 模式复核与多会话场景必测同站点试点 |

## 2. 实现范围（sasu-jbg-admin-pilot，Node 24 + 原生 http，零运行时依赖）

- OIDC：授权码 + PKCE(S256) + nonce；ID token JWKS 验签（iss/aud/exp/iat/nbf/nonce）；
- 本地会话：HttpOnly + SameSite=Lax，TTL 30 分钟；
- L3：`POST /backchannel-logout` 全口径校验（RS256/JWKS、iss、aud、events、**拒 nonce**、jti≤255 幂等、sid/sub 至少其一）；
- 角色映射：`JBG_ROLE_MAP`（sub→TEACHER/ADMIN）写死测试映射，**未映射一律 403**——不按姓名/手机号匹配（硬约束）；
- 业务占位：任务列表/发布/删除（内存存储）、报名页占位——**不接 datahub**、不含真实数据；
- 离线测试：`npm test` **18/18 全过**（mock JWKS + 假 token 端点，含映射三态、BC 全矩阵）。

## 3. 真实联调矩阵（Keycloak 8092 独立实例 + broker 18080 + spike 3003）

| 用例 | 结果 |
|---|---|
| 未登录访问任务页 → 302 /login | PASS |
| authorize 含 PKCE S256 + state + nonce | PASS |
| 教师密码登录 → 任务页显示 sub/role（写死映射 TEACHER） | PASS |
| 未映射 sub（管理员）登录 → 403 且不建会话 | PASS |
| 动作 A 踢人 T_res（第 1 轮） | PASS：0.62s，jti 0→1 |
| 动作 A 踢人 T_res（第 2 轮） | PASS：0.12s，jti 1→2 |
| 动作 A 踢人 T_res（第 3 轮） | PASS：0.13s，jti 2→3 |
| L1 前端登出（end_session + 本地会话-1） | PASS |

证据：`npm run e2e:jbg-admin`（4A 仓），日志 `/d/sasu-tmp/jbg-e2e-run2.log`；realm 新增 confidential client `sasu-jbg-admin`（占位符 secret，已随本轮 realm JSON 提交）。

## 4. 与旧 sasid 模型的冲突点（spike 实测确认）

1. **双权威并存**：spike 完全不读 `sasid`——用户在旧门户登录后访问新壳仍需重新认证一次。并存期策略（逐应用切换、不做双 Cookie 兼容）按适配方案 §3.1 执行即可，无技术障碍。
2. **登出语义升级**：旧 `/sso/logout`（iframe 清 Cookie）在新壳中不存在；L1+L3 与站点试点同口径，egate 广播对新壳无效——切换后旧门户登出**不能**终结新壳会话（缓解：L1 页面登出走 end_session；管理员踢人走 Keycloak）。这是切换点必须同步改造门户登出入口的原因。
3. **数据锚点**：spike 身份只按 `sub`（=person_id）；旧 `owner=username` 字段保留只读兼容，不回填。
4. **Keycloak 已知限制（继承自站点试点定案）**：dev/H2 下"同一用户多会话 + 动作 A"BC 只投 1 个（见 [Keycloak联调记录 §2.6](Keycloak联调记录.md)）；spike 的 3 轮均为单会话 kick，故 T_res 正常。prod 复核与多会话必测同样适用于本试点。

## 5. 工作量核对（对照适配方案 §5）

| 适配方案估计 | spike 实测 |
|---|---|
| 代码 2–3 人日（Python/FastAPI 版） | Node 版认证壳 0.5 人日（大量复用 sasu-pilot-demo 模块）；Python 版预计 +0.5–1 人日（栈不同） |
| realm client 0.5 人日 | 0.25 人日（复用 task-system/pilot 同款配置） |
| 测试 1–2 人日 | 0.5 人日（离线 18 条 + 在线矩阵复用模式） |

估算总量不变：**正式改造（含 datahub 对接与数据锚点迁移）仍按方案 §5 的 3–5 人日口径**。

## 6. 建议与决策请求

- **建议**：批准适配方案 §7 的**选项 A（正式改造）**，jbg admin 作为第 3 个试点进入正式排期；改造前先在本机验证旧平台 Python 栈可起（唯一未验证依赖）。
- 需要学校/用户确认：选项 A/B/C 三选一（A=改造、B=网关代理、C=降级 Phase 2）。
