# SASU 统一身份认证平台

为 SASU 建设统一身份认证系统（4A：认证 / 账号 / 授权 / 审计）。

**当前阶段**：Phase 1 第一批代码已落地（2026-11-20），并按 Keycloak 边界完成第一轮重构：broker 只做身份目录、身份源 connector 与策略判定，不再签发 JWT、不再维护第二套会话。Keycloak 26.x 负责登录、会话和 RS256 token；`keycloak-spi/` 已用 JDK 17 + Gradle 8.11.1 编译通过。`npm test` 71 条全过；Keycloak 26.0.7 已在本机临时 H2 上完成真实登录、认领码、身份切换、Admin 会话终止和**一次性票证登录 E2E**（`npm run e2e:ticket`），realm 可从 `keycloak/realm/sasu-realm.json` 导入。钉钉 connector（扫码/免登/事件）的钉钉外部调用全部 mock、**未真实联调**；扫码/免登已接一次性登录票证与 Keycloak `sasu-ticket` authenticator，`DINGTALK_ENABLED=false` 默认关闭；CAS / 微信真实运行时仍未联调；Docker 未安装，Keycloak 运行时不需要 Docker 也能验证。

---

## 文档索引

### 主报告

| 文档 | 内容 |
|---|---|
| [给老师的项目说明](docs/给老师的项目说明.md) | **给学校看的简版**：要做什么、为什么这么做、需要学校支持什么（不含技术细节） |
| [用户流程说明（请老师审阅）](docs/用户流程说明-待审阅.md) | **给学校审阅的流程稿**：从发号到毕业的完整用户旅程，含 9 项学校决策（第 4、9 项已答复） |
| [统一身份认证平台调研报告](docs/统一身份认证平台调研报告.md) | 架构选型、身份模型、身份源适配层（钉钉/微信 connector）、单点登出分层、合规定级、路线图 |
| [登录与账号设计](docs/登录与账号设计.md) | 技术版设计：手机号登录、认领码发放、多孩/教师兼家长处理、生命周期、审计清单 |
| [学生账号方案](docs/学生账号方案.md) | 学生独立账号：分学段、手机号优先、无号用「家长号+后缀」派生、三入口与解析接口；**替代《登录与账号设计》§2 D7 的旧口径** |
| [Keycloak 联调记录](docs/Keycloak联调记录.md) | 2026-11-20 真实 Keycloak 26.0.7 的工具链、验证矩阵、realm 导入与未覆盖边界 |
| [钉钉联调记录](docs/钉钉联调记录.md) | 钉钉 connector 的 mock 覆盖、未实现边界（Stream/Keycloak 运行态联调）与待决策 |
| [参考系统盘点（内部）](docs/参考系统盘点（内部）.md) | 旧平台参考包脱敏盘点：应用清单、sasid 会话模型与 person/persona 对照、试点候选分层（内部材料，非学校评审件） |
| [Phase1出口清单](docs/Phase1出口清单.md) | 试点清单（站点 + pilot demo + 第 3 个候选）、逐应用 T_res、staging 静态核对口径、审计可检索、未覆盖项与 Phase 2 候选 |
| [STAGING验收清单](docs/STAGING验收清单.md) | Phase 1 出口第 1 项（HTTPS/代理日志脱敏/非 root DB）的**待执行清单**：前置条件、Keycloak 生产模式与 realm 渲染命令、nginx `sasu_safe` 配置、日志 grep 与 Cookie 检查表、浏览器矩阵与证据格式（2026-11-22 前置条件未落实，未实测） |
| [第3试点-jbg-admin适配方案](docs/第3试点-jbg-admin适配方案.md) | 揭榜挂帅·后台接 Keycloak OIDC 的 1 页方案（现状/冲突/迁移/验收/工作量），供用户/学校三选一，未实现 |
| [第3试点-jbg-admin-spike结果](docs/第3试点-jbg-admin-spike结果.md) | 最小重建 spike 的实测结论：8/8 矩阵、3 轮 T_res、与 sasid 的冲突点、建议批准正式改造 |

### Phase 0 工具箱（`docs/phase0/`）

| 编号 | 文档 | 用途 | 谁填 |
|---|---|---|---|
| 00 | [执行手册](docs/phase0/00-README.md) | 出口标准、执行时间轴、兜底话术 | 项目负责人 |
| 01 | [下游系统盘点表](docs/phase0/01-下游系统盘点表.md) | 系统清单 + 协议现场判定方法 | 信息中心 / 我方工程师 |
| 02 | [权威数据源盘点](docs/phase0/02-权威数据源盘点.md) | 人员权威源、标识规则、数据质量评分 | 人事处 / 教务处 |
| 03 | [合规基线确认单](docs/phase0/03-合规基线确认单.md) | 等保、信创、未成年人、日志留存 | 信息中心 + 分管领导 |
| 04 | [验收用例与实测记录表](docs/phase0/04-验收用例与实测记录表.md) | 七条用例 + 登出秒数实测 | 我方工程师 |
| 05 | [统一接入规范（草案）](docs/phase0/05-统一接入规范（草案）.md) | 发给厂商的 OIDC/SAML/CAS 接入要求 | 我方产出，学校评审 |
| 06 | [环境与资源申请清单](docs/phase0/06-环境与资源申请清单.md) | 服务器、域名、钉钉权限、测试账号、自研应用清单 | 我方起草，学校回执 |

---

## 已确定的关键决策

| # | 决策 | 结论 |
|---|---|---|
| 1 | 架构主线 | 钉钉只作身份源，中间加标准协议 IdP（**已定 Keycloak 26.x**）+ 自研**身份源适配层**（首个 connector 为钉钉；微信同层、延后）；CAS 门面按存量 CAS 数量条件引入 |
| 2 | 账号主键 | 内部 `person_id`（UUIDv7）。**禁止**用手机号、姓名、学号、钉钉 ID 做主键 |
| 3 | 身份模型 | 1 Person / 1 Account / N Persona；一个家长多孩用多条关系，不是多个账号 |
| 4 | 单点登出 | 按 L1–L5 分层验收，逐应用标注"最大残留秒数"，不接受"支持单点登出" |
| 5 | 零信任 | 必做（**Phase 2 落地**；Phase 1 只承诺 L1+L5）。它是异构下游"踢人"的唯一保证（L4，≤30 秒） |
| 6 | 家长侧 | **本期上线**（2026-11-20 学校确认，原「降级为可选」作废）；多孩一个账号、登录后选孩子；排在教师侧之后，不牺牲教师里程碑 |
| 7 | 手机号 | 仅保留"登录名查号"（`phone_hash` 唯一索引）；**禁止**用于身份匹配/自动合并，跨系统按手机号查人调用 = 0 |
| 8 | 合规定级 | **不考虑等保**（2026-11-18 学校确认）。但日志留存 ≥6 个月、个人信息告知同意仍需满足 |
| 9 | 多身份 / 多孩 | **登录后由用户选择身份，不设默认**；多孩在同一账号内选择孩子（2026-11-20 学校确认） |
| 10 | 微信扫码 | **确定要做，但延后**（非本期）；依赖学校微信开放平台资质，本期只留接入点、界面关闭 |
| 11 | 会话权威 | **Keycloak 是唯一会话权威**；broker 不签 JWT、不维护第二套 session 或 token 撤销表；旧 access token 残留上限 = TTL（≤300 秒），切换身份/孩子后必须 refresh 换新 token |

## 待确认项（Phase 0 出口）

| # | 待确认 | 影响 |
|---|---|---|
| 1 | 存量 CAS 老系统是否 >5 个 | 决定是否引入 Apereo CAS 门面（≤3 不引 / >5 必引 / 4–5 看改造意愿）；全为自研 OIDC/SAML 应用则不引入 |
| 2 | 人事 / 学籍系统是否存在 | 决定账号治理的权威源 |
| 3 | ~~等保定级~~ | **已确认：不考虑等保**（2026-11-18） |
| 4 | 家长是否必须能用钉钉扫码 | 若必须，需评估专属钉钉成本 |

---

## 开发环境

| 依赖 | 版本要求 | 说明 |
|---|---|---|
| JDK | 17 或 21 | Keycloak 26 与 Apereo CAS 7 均要求 17+ |
| Gradle | 8.x | 构建 CAS overlay / Keycloak 扩展 |
| Node.js | 20+ | 身份源适配层（broker）与验证脚本 |
| PostgreSQL | 15+ | 目录库与审计 |
| Docker | 可选但推荐 | 本地复现环境；生产建议容器化 |

**本机现状**：JDK 17 / 21 与 Gradle 8.11.1 都已存在，但**都不在 PATH 上**（PATH 里的 `java` 是 Oracle JRE 1.8）。实测可用路径与用法见 `AGENTS.md`「构建工具链」。

Phase 0 出口清单确认后进入 **Phase 1 编码**，技术验证并入 Phase 1 首批迭代，不再单独设 POC 阶段。

---

## 代码结构（2026-11-20 起）

| 路径 | 内容 |
|---|---|
| `migrations/` | 十段 SQL：账号模型、Keycloak 会话镜像与登出任务、RLS 与审计强制约束、connector state 持久化、一次性登录票证、租户范围唯一键与预留表注释、认领码批次约束、手机号换绑、认领码按身份发放、换号级联派生登录名；用 `npm run db:migrate` 执行 |
| `src/domain/` | UUIDv7、手机号归一与 `phone_hash`、认领码、密码策略（纯函数） |
| `src/store/` | 租户强制的数据访问层；应用角色 `sasu_app` 受 RLS 约束 |
| `src/keycloak/` | Keycloak JWKS/RS256 验签、Admin API 会话终止；**没有任何本地签名密钥** |
| `src/service/` | 身份目录、外部身份四元组解析、认领码与**认领码批次发放（生成即导出 CSV，可按家长或学生发）**、密码校验、persona/孩子策略、一次性登录票证、**手机号换绑（申请 + 管理员核验，级联学生派生登录名）**、**学生派生登录名分配与学生入口解析**、登出编排、审计、限流 |
| `src/http/` | Fastify 路由：`/me`、`/me/children`、受保护示例资源，以及供 Keycloak SPI 调用的 `/internal/keycloak/*`；来源路由一律由 connector 注册器挂载，本层不出现 `corpId` 等单一来源字段 |
| `keycloak-spi/` | Keycloak 26.x 扩展：UserStorageProvider、一次性票证/登录/persona 选择 authenticator、claims mapper |
| `keycloak/realm/` | 可导入的 `sasu` realm（认证流、`sasu-claims` scope、Admin service account）；敏感值用 `${SASU_*}` 占位符 |
| `src/broker/connectors/` | 身份源 connector：钉钉扫码、工作台免登、事件幂等、应用 token 缓存与专有标识转换；微信只保留同层接入点 |
| `tests/` | `node:test` + PGlite，覆盖 AC-01 越权、AC-06 换号、租户隔离、Keycloak token 验证、登出委托、connector state 与一次性票证 |

```powershell
npm install
npm run typecheck
npm test          # 不需要 Docker / 真实数据库
```

常用命令、代码地图与已知坑见 `AGENTS.md`。

### 技术路径（本轮重构后的边界）

```text
浏览器 / 钉钉 / 后续微信
        │
        ▼
  Keycloak 26.x  ── UserStorageProvider ──►  sasu-broker 内部目录接口
  （唯一会话权威）      Authenticator              （person/persona/关系）
        │                    │
        │                    └── 认领码、密码校验、家长/孩子越权判定
        │
        └── RS256 access/id token ──► 应用只验证 Keycloak JWKS
```

- `sub` 固定为 `person_id`（UUIDv7），不是 Keycloak 的 federated storage id；

> **已知阻塞（2026-11-21，已关闭）**：Keycloak 联邦用户是只读的，Admin API 无法给
> `sasu-broker` 用户分配 `sasu-task-system` 的 client roles；处理结论是不改 SPI，
> 站点授权改用站点本地 `sso_access` 名单（Keycloak 对该 client 只认证），对应角色与
> mapper 已从 realm 删除。详见 `keycloak-spi/README.md` 的“联邦用户角色映射只读”一节
> 与 `keycloak/realm/README.md`。
- `active_persona` / `current_student_id` 来自当前 Keycloak 会话 notes，应用不得自行拼接；
- 登出由 Keycloak `end_session_endpoint` 或 Admin API 完成；broker 只记录实测残留，不伪造本地撤销；
- 身份切换由 `POST /realms/sasu/sasu/switch-persona` 写回当前 Keycloak 会话，客户端用 refresh token 取新 access token；旧 token 的残留上限仍是 access TTL；
- 微信本期 `WECHAT_ENABLED=false`，以后作为 broker 的 `wechat` connector 接入，最终仍由 Keycloak 签发会话，不另建 IdP;
- **钉钉与微信同属身份源 connector**：connector 层才认识 `corpId`/`unionId`/`openid`；核心目录与策略层只认 `external_identity` 四位组，不得出现任何单一来源的专有字段。
- 钉钉解析成功后 broker 签发 **60 秒一次性登录票证**；浏览器把 `sasu_ticket`
  带回 Keycloak，`SasuTicketAuthenticator` 调 broker 内部接口兑换后继续 persona
  选择。票证不是会话，Keycloak 仍是唯一会话权威。

---

## 相关标准与规范

- GB/T 22239-2019 信息安全技术 网络安全等级保护基本要求（**本期不适用**，仅日后改判定级时参考）
- 《中华人民共和国个人信息保护法》第 28、31、55、56 条
- 《中华人民共和国网络安全法》（2025 修正，2026-01-01 施行）第二十三条
- 国家智慧教育公共服务枢纽《统一身份认证接入规范》
