# Phase 1 出口清单

> 上级文档：[README 已确定的关键决策](../README.md) ｜ 关联：[04 验收用例与实测记录表](phase0/04-验收用例与实测记录表.md)、[05 统一接入规范 §3](phase0/05-统一接入规范（草案）.md)、[Keycloak联调记录](Keycloak联调记录.md)、[参考系统盘点（内部）](参考系统盘点（内部）.md)
> 版本：v0.2 ｜ 日期：2026-11-22
> 口径：本清单只接受"实测秒数 + 可复现命令/证据路径"，不接受"已支持"。Phase 1 不进入 Phase 2（CAS 门面、零信任网关、家长端、学生端均不在本清单）。

---

## 1. 结论快照

> **Phase 1 出口状态（2026-11-22）：未通过（有条件）**。缺口 = 第 3 个试点待用户/学校三选一（方案与 spike 已备，未获批准不实施）+ 站点 L3 在"多会话 + 动作 A"场景不闭环（**prod 模式复核已完成 2026-11-22：`start --optimized` + MySQL 下 4 轮仍只投 1/4，定性为 Keycloak 26.0.7 动作 A 产品行为/缺陷，与运行模式/存储无关；可执行踢人路径 = 动作 B 逐 sid/编排器，缓解改造待批准**，见 §2.1/联调记录 §2.6）+ staging 的 HTTPS/代理日志/非 root DB 未实测。不满足出口标准的项均如实保留，不用"收尾完成"替代"出口通过"。

| 出口项 | 结论 |
|---|---|
| 试点应用 | **2 个已验收**（站点 sasu-task-system、sasu-pilot-demo）+ **第 3 个未完成**（候选与阻塞见 §2.3，不凑数） |
| 教师 SSO 日常可用 | **达成**（两个试点均为教师密码登录真实 Keycloak 26.0.7 全链路） |
| 学生本地登录 | **达成**（站点 stu_pilot 本地账号登录，SSO 通道对学生不开放） |
| 管理员 break-glass 30 分钟 | **达成（站点侧）**：`SASU_SSO_ADMIN_LOCAL_FALLBACK` 应急开关 + 1800 秒会话，生产默认 false；本轮为静态核对，未演练应急切换 |
| 逐应用 T_res ≤5 秒 | **达标**：站点 0.78s / demo 实测见 §2 表；例外已标注 |
| 审计可检索 | **达成**（登录/登出/认领码在 4A `audit_log`；access 变更/JIT 在站点 `audit_logs`，两处均可按 action 检索） |
| staging/生产模式验收 | **部分**：仅本机生产模式配置静态核对 + localhost 验收；**HTTPS / Secure Cookie / 反向代理日志脱敏未实测**（无域名/证书/nginx，未装新组件） |

## 2. 试点应用清单

### 2.1 站点 `sasu-task-system`（第 1 个试点）

| 项 | 值 |
|---|---|
| 协议 | OIDC 授权码 + PKCE(S256) + nonce；confidential client |
| 授权 | 站点本地 `sso_access` 名单（TEACHER/ADMIN），JIT 建号；**Keycloak 只认证**（client roles 已删除） |
| 登出 | L1（本地撤销 + end_session）+ L3（backchannel logout，jti 幂等落 `sso_logout_jtis`） |
| T_res（动作 A 踢人） | **HTTP 0.78 秒 / DB 0.593 秒**（≤5 秒达标） |
| 测试账号（虚构） | 教师 138****0021（sso_access TEACHER）、管理员 138****0022（ADMIN）、无名单 138****0023 |
| 证据 | 站点仓 `deploy/SSO-KEYCLOAK.md` §7.3 浏览器矩阵与 T_res；4A 仓 `npm run e2e:task-system` |
| 备注 | 脚本矩阵 FAIL 定案（2026-11-22 最小复现）：**Keycloak 26.0.7 在"同一用户多会话 + 动作 A"下 backchain logout 只投递 1 个、其余丢失**（单会话 10/10、多会话 dev/H2 0/4、动作 B 4/4；曾误记为"角色变化旧会话 401"已更正）。**同日 prod 模式复核（`start --optimized` + MySQL 独立库 kc_bc）：4 轮 × 4 会话仍全部 1/4 投递、逐 sid 动作 B 4/4（0.06–0.09s）——定性为 Keycloak 动作 A 产品行为/缺陷，与 dev/H2 无关**（证据 [Keycloak联调记录 §2.6](Keycloak联调记录.md)、`/d/sasu-tmp/bc-prod-run4.log`）。站点侧 BC 处理零缺陷（token 到达即删）；多会话踢人验收路径 = **动作 B 逐 sid/站点编排器**（缓解改造待批准，不在本轮实现） |

### 2.2 `sasu-pilot-demo`（第 2 个试点，本轮新增）

| 项 | 值 |
|---|---|
| 仓库 | `D:\GYH\coding\git\sasu-pilot-demo`（main 分支，独立仓，未 push） |
| 技术栈 | Node 24 + 原生 `node:http` + TypeScript（无转译运行），**零运行时依赖** |
| 协议 | OIDC 授权码 + PKCE(S256) + nonce；ID token JWKS 验签（iss/aud/exp/iat/nbf/nonce）；confidential client `sasu-pilot-demo` |
| 本地会话 | HttpOnly + SameSite=Lax + TTL 1800 秒 Cookie；页面显示 sub / person_id / active_persona |
| 登出 | L1（删服务端会话 + 清 Cookie + end_session 带 id_token_hint，no-store）+ L3（`POST /backchannel-logout`，05 §3.3 全口径校验：RS256/JWKS、iss、aud、exp/iat/nbf、events、**拒 nonce**、jti≤255 幂等、sid/sub 至少其一） |
| 离线测试 | `npm test`：**20/20 全过**（mock JWKS + 假 token 端点，零网络） |
| 脚本 E2E | 4A 仓 `npm run e2e:pilot-demo`：**8/8 全 PASS**（broker 18080 + Keycloak 8092[独立端口，不占共享 8082] + demo 3001；2026-11-21 四轮运行 T_res = 0.65 / 0.82 / 0.96 / 0.70 秒） |
| 浏览器验收 | IAB 真实浏览器：未登录 302 → Keycloak 登录页（PKCE S256/nonce/state 可见）→ 教师密码登录 → 个人页显示 sub=person_id（UUIDv7）/ active_persona=staff / 会话剩余 1800s；「登出（全局）」→ end_session → 回登录页且 SSO Cookie 已清，**PASS**。管理员踢人项：Keycloak 会话终止已验证（admin logout 204、sessions 清空），但浏览器场景的 kick 观测受本机共享 Keycloak 实例（8082，用户/其他会话管理）干扰——**该结论以脚本化 E2E 四轮为准** |
| 测试账号（虚构） | 教师 138****0031（staff persona） |
| 备注 | realm client secret 仅由 `${SASU_PILOT_DEMO_CLIENT_SECRET}` 注入 |

### 2.3 第 3 个试点：未完成（候选与阻塞，不凑数）

**结论：本轮第 3 个试点未完成。** 不给同一应用注册两个 client 凑数，不把参考系统盘点当试点。

- **首选候选**：旧平台「揭榜挂帅·后台」（jbg admin，旧端口 30013）——自研 FastAPI、纯表单登录 + `/api/auth/verify` 中转、教师/管理员单一用户面，是旧平台里改造成标准 OIDC 代价最小的应用（见 [参考系统盘点（内部）](参考系统盘点（内部）.md) §5.1）。
- **阻塞**：按本轮边界，改造旧应用需先出 1 页适配方案（sasid 中央会话与 Keycloak 唯一权威的冲突、登出层级从"iframe 广播"升级到 BC 端点、并存期会话迁移）并**停下等确认**；且旧平台 Python 运行环境未在本机验证。
- **方案已出 + spike 已验证**：[适配方案](第3试点-jbg-admin适配方案.md)（三选一决策点）+ [spike 结果](第3试点-jbg-admin-spike结果.md)（最小重建 8/8 矩阵、3 轮 T_res 0.62/0.12/0.13s、未映射 403、建议批准改造）——**仍待用户/学校三选一，第 3 个试点未完成、Phase 1 不出口**。
- **次选**：涂卡回收 omr（30012）、常规检查 checkup（30016），认证面同构，改造路径相同。
- **不入选**：过程性评价 pe（数据层"姓名即主键"缺陷未修）、学生个人主页（撞家长端里程碑）、揭榜挂帅前台（免登录是产品语义）、egate/Casdoor（退役组件）。

## 3. 逐应用 T_res 表（动作 A：Keycloak 全会话终止 → 下一次请求失效）

| 应用 | 协议 | 登出层级 | 最大残留秒数（实测） | 判定（≤5s） | 证据 |
|---|---|---|---|---|---|
| sasu-task-system（站点） | OIDC + BC logout | L1 + L3 | 健康轮 **0.61 / 0.78 / 0.232**（HTTP 口径）；**多会话 + 动作 A 场景 BC 只投 1/4——dev/H2 与 prod（--optimized + MySQL）均复现（prod 4 轮 × 4 会话，逐 sid 动作 B 4/4 = 0.06–0.09s），定性 Keycloak 26.0.7 动作 A 产品行为/缺陷**，见 Keycloak联调记录 §2.6 | **有条件**（单会话 PASS；多会话踢人路径 = 动作 B 逐 sid/编排器，缓解改造待批准） | 站点 `deploy/SSO-KEYCLOAK.md` §7.3；4A Keycloak联调记录 §2.6；`/d/sasu-tmp/bc-prod-run4.log` |
| sasu-pilot-demo | OIDC + BC logout | L1 + L3 | **0.65 / 0.82 / 0.96 / 0.70**（四轮独立运行；BC logout 实际投递、jti 落账、会话 1→0） | PASS | 4A 仓 `npm run e2e:pilot-demo` 矩阵（8/8） |
| 学生本地登录（站点） | 本地会话 | L1 | 不适用（无 IdP token，SSO 踢人不涉及） | — | 站点 e2e 用例 7 |
| 管理员本地 break-glass（站点） | 本地会话 | L1 | 不适用（应急通道，1800 秒固定 TTL） | — | 站点 `deploy/SSO-KEYCLOAK.md` §140 |

> 未接入应用不写"已支持"：其余存量系统按 [01 下游系统盘点表](phase0/01-下游系统盘点表.md) 待学校回填，Phase 2 按 L4（网关 ≤30 秒）承诺。

## 4. staging/生产模式验收（本轮口径）

**本机生产模式配置静态核对（已完成）**：

- [x] access token TTL ≤300 秒：broker `MAX_ACCESS_TOKEN_TTL_SECONDS=300` 强制；realm `access.token.lifespan=300`
- [x] realm JSON 可解析、client 可导入（两轮 E2E 导入 148 change sets 全过 + client 探针）
- [x] token/secret 不落日志：4A src、SPI、demo 全量 grep 无 token/secret/id_token_hint 输出；demo 启动日志仅端口/issuer/clientId
- [x] 会话 Cookie 属性静态核对：demo `pilot_demo_session` HttpOnly + SameSite=Lax + Max-Age=1800（E2E 用例 7）；站点 `sasu_token` 同口径（站点文档 §7.3）
- [x] PILOT_COOKIE_SECURE 开关存在，代码按 HTTPS 注入 `Secure`；生产默认必须置 1
- [x] 站点管理面 `SASU_SSO_ADMIN_LOCAL_FALLBACK` 生产默认 false（break-glass 不常开）

**未实测（无 staging，明确标注）**：

- [ ] **HTTPS / TLS 终结 / Secure Cookie 全链路**（本机仅 HTTP + localhost）
- [ ] **反向代理（Nginx）日志脱敏**：`sasu_ticket` / `id_token_hint` 不进访问日志——无 nginx，未实测；当前静态核对仅覆盖应用侧日志
- [ ] 非 root MySQL 账号 / 生产 Postgres 权限分离（本机开发库 root 无密码，仅联调）
- [ ] Keycloak 生产模式 `start --optimized` + 正式 hostname + HTTPS 端点（本轮用 start-dev + hostname-strict=false，仅联调口径）
- [ ] 真实钉钉来源（本轮不含钉钉；见钉钉联调记录）

## 5. 审计可检索

| 检索项 | 位置 | action 值 | 备注 |
|---|---|---|---|
| 登录 / 登出 | 4A broker `audit_log`（RLS 隔离、只追加） | `auth.login` / `auth.logout` | |
| 认领码使用 / 拒绝 | 4A `audit_log` | `claim_code.used` / `claim_code.rejected` | 首次绑定留痕 |
| 登录票证 | 4A `audit_log` | `login_ticket.issue` / `login_ticket.redeem` | 免登/扫码链路 |
| 人事禁用 | 4A `audit_log` | `person.disable` | |
| access 名单变更 / JIT | 站点 `audit_logs` | `USER_SSO_ACCESS_ROLE` 等 | e2e 用例 5 验证 audits≥1 |
| BC 登出回执 | 站点 `sso_logout_jtis` 表 | — | jti 幂等可查；demo 侧 `/health` 暴露 jti 计数 |

## 6. 未覆盖项与 Phase 2 候选

**Phase 1 未覆盖（如实列出）**：

1. 第 3 个试点（候选 jbg admin，见 §2.3——适配方案与 spike 已完成，待用户/学校三选一批准后实施）
2. HTTPS / Secure Cookie / 代理日志脱敏（§4 未实测项）
3. 钉钉真实运行态联调（现有钉钉 connector 全 mock，见 `docs/钉钉联调记录.md`）
4. CAS / 微信运行时（按边界不做，微信仅留数据模型与接入点）
5. L2/L4 登出层（access token 残留上限 = TTL ≤300 秒已核对；网关兜底属 Phase 2）
6. break-glass 应急演练（开关与 1800 秒会话已核对，未走演练）
7. 站点多会话踢人缓解改造（动作 B 逐 sid/编排器；BC 定案见 §2.1 与联调记录 §2.6，待批准）

**Phase 2 候选清单（来自参考系统盘点，按优先级）**：

1. 揭榜挂帅·后台 OIDC 改造（适配方案 + spike 已备，待学校/用户三选一：A=改造 / B=网关代理 / C=降级 Phase 2）
2. 站点多会话踢人编排器（动作 B 逐 sid，BC 缓解；随第 1 项或独立排期）
2. 揭榜挂帅·前台：网关代理或免登录豁免决策
3. 学生个人主页 stupage：随家长端里程碑（先修"姓名匹配"数据锚点）
4. datahub 服务间凭据切换（`X-Internal-Token` → 新平台 internal token）
5. 零信任网关（Pomerium/APISIX）覆盖"厂商不给改"批次；CAS 门面视存量 CAS 数量判定（当前盘点：旧平台无标准协议应用，不触发）
6. egate / Casdoor 退役与门户入口切换

## 7. 证据与复现

| 项 | 命令 / 路径 |
|---|---|
| 4A 全量测试 | `npm run typecheck && npm test && npm run build`（71 条） |
| demo 离线测试 | `sasu-pilot-demo` 仓 `npm test`（20 条） |
| demo 全链路 E2E | 4A 仓 `npm run e2e:pilot-demo`（矩阵含 T_res） |
| 站点 E2E | 4A 仓 `npm run e2e:task-system` |
| realm 导入验证 | 上述 E2E 内含 `kc.bat import`（--optimized）+ client 探针 |
| 分支 | 4A：`feat/phase1-pilots`；demo：独立仓 main；站点：本轮无改动 |
