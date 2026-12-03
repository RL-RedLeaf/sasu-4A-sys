# AGENTS.md

## 仓库状态（先读这一节）

Phase 1 第一批代码已落地（2026-11-20），并完成 Keycloak 方向重构：**Keycloak 是唯一会话权威，broker 不签发 token、不维护第二套 session**。当前可运行的是 Node/TypeScript 目录与策略层，以及 Keycloak 26.x SPI（`keycloak-spi/`）。Keycloak 26.0.7 已用临时 H2 联调；钉钉 connector 已实现（扫码/免登/事件，state 已 PostgreSQL 持久化，扫码/免登已接一次性票证，钉钉外部调用全部 mock，**未真实联调**，见 `docs/钉钉联调记录.md`）；CAS / 微信真实运行时**尚未联调**，不要假设它们已存在。

- 目录：`migrations/` 是十段 SQL（建表 / Keycloak 会话镜像与登出任务 / 强制约束 / connector state / 一次性登录票证 / 租户范围唯一键与预留表注释 / 认领码批次约束 / 手机号换绑 / 认领码按身份发放 / 换号级联派生登录名）；`src/` 是 broker 的目录、策略与 Keycloak token 验签层（Node 20+，TypeScript 无转译运行）；`keycloak-spi/` 是 Keycloak 26.x 扩展；`tests/` 用 PGlite 跑真实 Postgres 语义（RLS、`SET ROLE`、触发器都生效），不依赖 Docker。
- 已验证：`npm run typecheck`、`npm test`（121 条全过）、`npm run build`；`keycloak-spi` 已用 JDK 17 + Gradle 8.11.1 执行 `compileJava` / `jar` 通过，产出 `keycloak-spi/build/libs/sasu-keycloak-spi-0.1.0.jar`。Keycloak 26.0.7 已实测教师密码登录、家长登录、认领码一次性、身份/孩子切换、refresh token 重签、CORS 和 Admin 会话终止；**票证登录 E2E 已跑（含无票登录回退与 persona 选择）**，命令 `npm run e2e:ticket`，矩阵见 `docs/Keycloak联调记录.md` §2.1。
- **JDK 17 与 Gradle 8.11.1 在本机可用，但都不在 PATH 上**（`where.exe java` 只看到 Oracle JRE 1.8，别被它骗了）。实测可用路径：
  - JDK 17：`C:\Users\guyuh\AppData\Roaming\.minecraft\runtime\java-runtime-gamma-snapshot`（Microsoft OpenJDK 17.0.8，含 `javac`）
  - JDK 21：`...\.minecraft\runtime\java-runtime-delta`（21.0.3，含 `javac`）
  - Gradle：`D:\gradle-8.11.1\bin\gradle.bat`
  - 用法：`$env:JAVA_HOME='<上面 JDK 17 路径>'; & 'D:\gradle-8.11.1\bin\gradle.bat' <task>`
  - 已实测：`sourceCompatibility=17` + `options.release=17` 编译产出 classfile major=61，Java 17 构建链可用。
  - **不要**跑 `gradlew`：它会把发行版下载进 `~/.gradle/wrapper`，污染用户目录。要验证就显式用 `-g $env:TEMP\...` 指定独立的 `GRADLE_USER_HOME`。
- Docker 仍未安装；但 Keycloak 运行时可用官方发行包 + JDK 17 直接启动（**不需要 Docker**）。CAS 尚未启动验证。
- 早前一次冷启动核对（`458180b`，7 个提交）已过期；当前以 `git log` 实际结果为准，不要引用旧哈希。
- 本机 Windows 沙箱曾因工作区缺少"取得所有权"的权限，导致**所有 pwsh 命令在启动阶段就失败**（报 `SetNamedSecurityInfoW failed`）；已修，诊断报告与回滚脚本在仓库外的 `D:\GYH\coding\git\dsh-acl-reports\sasu-4A-sys\`。再遇到同类失败先看那里，不要盲目重试。
- Windows + 中文文件名/全角括号，shell 操作必须加引号；控制台会把中文显示成乱码，看内容用 `read` / `grep`，不要靠 `Get-Content` 判断。
- 单分支 `main`，无 CI、pre-commit、PR 模板。提交前自查，没有流水线兜底。
- `ref/` 是真实通讯录参考包，**已在 `.gitignore` 里挡住**，不要解除、不要复制其中任何真实姓名/手机号进代码或测试。

## 常用命令

```powershell
npm install          # 首次；Node 24 已装，npm 11
npm run typecheck    # tsc --noEmit
npm test             # node --import tsx --test tests/*.test.ts（含 PGlite 集成测试）
npm run build        # 输出 dist/
npm run dev          # 起 HTTP 服务（需要真实 Postgres，见下）
npm run db:migrate   # 以 owner 身份跑 migrations/，插入默认租户，并用 SASU_APP_DB_PASSWORD 覆盖 sasu_app 口令

$env:JAVA_HOME='C:\Users\guyuh\AppData\Roaming\.minecraft\runtime\java-runtime-gamma-snapshot'
$env:GRADLE_USER_HOME="$env:TEMP\sasu-gradle-home"
& 'D:\gradle-8.11.1\bin\gradle.bat' -p keycloak-spi jar --no-daemon

# 可选的 Keycloak realm 导入；先设置 SASU_* 环境变量，详见 keycloak/realm/README.md
& '<KEYCLOAK_HOME>\bin\kc.bat' import --file keycloak/realm/sasu-realm.json --optimized
```

`npm test` 不需要数据库，也不需要网络：PGlite 在进程内起一个真实 Postgres。`npm run dev` / `db:migrate` 才需要 `DATABASE_URL`（应用角色）与 `MIGRATION_DATABASE_URL`（owner）。生产跑 `db:migrate` 还必须设 `SASU_APP_DB_PASSWORD`（≥16 位）：迁移里的 `sasu_app` 口令是占位值，缺这个变量会直接失败，避免占位口令进生产。

## 代码地图（照着改，不要另起一套）

| 路径 | 管什么 |
|---|---|
| `migrations/0001_identity.sql` | `person` / `persona` / `student` / `guardian_relation` / `external_identity` / `claim_code` / `app_registry` / `audit_log` |
| `migrations/0002_session.sql` | Keycloak `sid` 的只读 session 镜像 / `logout_job` / `logout_target` / 钉钉事件去重 / 认领码批次；**没有 token_revocation** |
| `migrations/0003_enforce.sql` | RLS 强制租户隔离、审计只追加、`person_id` 不可改、禁用明文手机号列 |
| `migrations/0004_auth_state.sql` | OAuth `state` / `authCode` 持久化（哈希 + 单次使用 + 独立内部 RLS） |
| `migrations/0005_login_ticket.sql` | 一次性登录票证（哈希 + 60 秒 TTL + 原子兑换函数） |
| `migrations/0006_schema_hardening.sql` | 唯一键纳入 `tenant_id`（`external_identity` 四位组、`app_registry` 主键）+ `session`/`logout_target`/`app_registry` 标注为"无写入路径的预留表" |
| `migrations/0007_claim_batch.sql` | 同一人在同一批次只能有一个 `issued` 码（部分唯一索引）+ 批次检索索引 |
| `migrations/0008_phone_change.sql` | `phone_change`：换号申请与历史（只存 hash + 脱敏串，一人同时只能一条 pending） |
| `migrations/0009_student_login.sql` | `claim_batch.audience`（家长/学生）+ `person.phone_hash` 语义扩展注释（学生无号时存派生登录名哈希） |
| `migrations/0010_phone_change_derived.sql` | `phone_change.pending_derived_logins`：换号申请时预计算的学生派生登录名，审批时应用、拒绝时丢弃 |
| `src/domain/` | UUIDv7、手机号归一与 HMAC、认领码、密码策略；**纯函数，无 IO** |
| `src/store/db.ts` | `withTenant()` + `GuardedDatabase`：所有查询必须带租户，事务内自动 `SET LOCAL ROLE sasu_app` |
| `src/keycloak/` | `tokenVerifier`（Keycloak JWKS + RS256 + claims）与 `adminClient`（Admin API 终止会话） |
| `src/service/` | `identityDirectory`（目录、认领码、密码校验、persona/孩子策略）、`claimBatchService`（按班级生成 + 一次性导出 CSV + 整批作废；`audience=guardian|student` 分别给家长与学生发码）、`phoneChangeService`（换号申请与管理员核验；家长换号时级联学生派生登录名）、`studentLoginService`（派生登录名分配 + 学生入口解析）、`loginTicketService`（一次性票证）、`logoutService`（委托 Keycloak）、审计、限流 |
| `src/http/appFactory.ts` | 公开路由只接受 Keycloak bearer token；`/internal/keycloak/*` 需要 `X-Sasu-Internal-Token`，token 不放 URL |
| `src/broker/connectors/` | 身份源 connector 接口与实现（`dingtalk/` 首个，`wechat/` 延后）；**只有这一层认识 `corpId`/`unionId`/`openid`**；`pgAuthStateStore` 支持 `AUTH_STATE_STORE=pg`，生产默认 pg，`memoryAuthStateStore` 仅允许 dev/test |
| `keycloak-spi/` | Keycloak 26.x UserStorageProvider、UserQueryProvider、登录/票证/persona authenticator、claims mapper、realm switch endpoint；只做 SPI，不 fork Keycloak |
| `keycloak/realm/` | 已清洗的 `sasu` realm 导出；broker URL、内部 token、Admin client secret 用环境占位符，不能写入真实值 |
| `tests/` | `http` / `auth` / `logout` / `tenancy` / `concurrency` / `domain` / `keycloakAdmin` / `dingtalk` / `authState` / `loginTicket` / `claimBatch` / `phoneChange` / `studentAccount` / `studentLogin` 十四组；`support/fixtures.ts` 是唯一测试数据源，全为虚构值 |

## 构建工具链（本机实测）

| 件 | 路径 / 版本 | 在 PATH？ | 备注 |
|---|---|---|---|
| Node | 24.13.0（`node`） | ✅ | npm 11.6.2 |
| JDK 17 | `%APPDATA%\.minecraft\runtime\java-runtime-gamma-snapshot`（17.0.8） | ❌ | **Java 侧构建一律用它** |
| JDK 21 | `%APPDATA%\.minecraft\runtime\java-runtime-delta`（21.0.3） | ❌ | Keycloak 26 可跑在 21 |
| Gradle | `D:\gradle-8.11.1`（8.11.1） | ❌ | 用 `bin\gradle.bat`，不要用 `gradlew` |
| Docker | 未安装 | ❌ | 容器化运行环境待补 |

> 这两个 JDK 是 Minecraft 自带的 runtime，路径稳定、可复现，但**不属于本项目的受控环境**。正式 CI 或交付环境应改为独立安装的 JDK 17，届时替换 `JAVA_HOME` 即可，代码不受影响。
>
> **没有为本轮改动安装 JDK/Gradle。** Java 构建只用了本文件声明的 Minecraft JDK 17 和 `D:\gradle-8.11.1`；Keycloak 26.0.7 只用了官方发行包解压到 `%TEMP%`，未下载或安装 Docker。

**改代码时的十个坑**（已经踩过或已验证的边界，别重犯）：

1. `GuardedDatabase` 在事务里复用同一个连接；**不要**在 `withTenant()` 外直接调 `db.query()`，会抛 `no tenant scope`——这是故意的，防止漏写 `where tenant_id`。
2. **不要在 broker 里重新长出 session/revocation 第二权威**。Keycloak 的 RS256 token 只能验签；L5 已签发 token 的残留上限就是 access TTL（≤300 秒），旧 token 不可能被 broker 用本地表"秒撤"。身份/孩子切换必须写回 Keycloak 会话 notes 并重签 token，或结束 Keycloak 会话后重新认证。
3. 事务句柄存在 `AsyncLocalStorage` 里，**不要**改回实例字段。挂实例字段时并发请求会共用同一连接，第二个租户能读到第一个租户的行（回归测试见 `tests/concurrency.test.ts`；这条曾经真的写错并修掉）。
4. **来源差异只能在 connector 层**。曾把钉钉路由（`corpId/eventType`）写在核心 `appFactory` 里，违反"核心不认识单一来源"，已改为 `src/broker/connectors/dingtalk/routes.ts` + 统一 `ConnectorRouteRegistrar`；新增来源照此办理，不要往 `appFactory` 塞来源字段。
5. **登录票证兑换不能绕开受控函数**。`login_ticket` 有租户 RLS，但兑换发生在租户上下文之外；只能通过 `redeem_login_ticket()`（`SECURITY DEFINER`，只按随机哈希消费一行）完成，不能让 `sasu_app` 直接跨租户读表，也不能把 `person_id`/`tenant_id` 放进浏览器参数。

6. **票证 E2E 的 Cookie 罐必须按场景隔离**。同一 Cookie 罐先后登录不同人时，Keycloak 会复用已建立的会话，票证可能直接发 code 而跳过 persona 页；每个场景都要新建 Cookie 罐，提交 persona 后还要走完重定向再断言 token。

7. **`session` / `logout_target` / `app_registry` 三张表只有 schema，没有写入路径**（`0006` 已用 `comment on table` 标注）。别被文档里的"sid 只读镜像""逐应用残留秒数"误导成"已经在跑"：写 `session` 需要 Keycloak `EventListenerProvider`，逐应用 `logout_target` 需要 Phase 2 的登出编排器，两者都尚未实现。

8. **认领码哈希的输入必须先去横线**。`generateClaimCode()` 返回的是展示格式 `XXXX-XXXX`，而 `claim()` 校验时用 `normalizeClaimCode()` 去掉横线。直接 `hashClaimCode(generateClaimCode())` 会让生成的码永远验不过（本轮踩过，被 `tests/claimBatch.test.ts` 抓到）。落库一律 `hashClaimCode(normalizeClaimCode(code))`。

9. **`authorizeStudentAccess` 的 student 分支不能拿 `persona_id` 比 `student_id`**。两者是不同的 UUID（`student.persona_id` 是外键、`student.student_id` 是主键），直接比会让学生访问自己的数据也 403。必须按 `persona_id` 反查 `student_id` 再比。学生不能登录期间这是死代码，一旦开放登录就 100% 复现（2026-12-02 修复，回归见 `tests/studentAccount.test.ts` S-02）。

10. **派生登录名 `家长号.序号` 只能在「手里有明文手机号」的那一刻算出来**。库里只有 HMAC，事后无法从哈希反推。三个合法时点：建号（管理端传 `guardianPhone` 明文）、换号申请（用新号明文预计算存进 `phone_change.pending_derived_logins`，审批时应用）、学生入口解析（用用户当次输入的号 + 库里 slot 重拼）。任何「批量重算全部派生名」的需求都不成立，除非重新采集明文。

## 需求与设计的权威来源（冲突时按此优先级）

| 顺序 | 来源 | 管什么 |
|---|---|---|
| 1 | `README.md`「已确定的关键决策」 | 11 条已拍板结论（决策 9 身份选择、10 微信延后、11 Keycloak 唯一会话权威），最高优先级 |
| 2 | `docs/登录与账号设计.md` | 账号模型、首次登录/认领码、生命周期、边界与"明确不做"；**学生账号口径以 [学生账号方案](docs/学生账号方案.md) 为准**（§2 D7 的"学生不做"已作废，2026-12-02） |
| 3 | `docs/统一身份认证平台调研报告.md` §6 架构 / §7 账号模型 / §8 身份源适配层 / §9 零信任 | 组件职责与分层，代码结构照此实现 |
| 4 | `docs/phase0/05-统一接入规范（草案）.md` §3 登出、§4.4 禁止事项 | 协议与登出的验收口径 |
| 5 | `docs/phase0/04-验收用例与实测记录表.md` | AC-01…AC-07，改动前先看会破坏哪条 |
| 6 | `docs/phase0/03-合规基线确认单.md` | 合规现状（C-01…C-07） |

改主报告章节标题前先全仓 grep `§12`、`#12-` 之类引用，否则会留下死锚点。

## 编码硬约束（违反即返工）

- 主键 `person_id` = **UUIDv7**。禁止用手机号 / 学号 / 工号 / 姓名 / 邮箱 / 钉钉 userId 作主键或身份锚点；登录名允许在 `phone_hash` 上建唯一索引（只用于查号，不参与身份判定）；`sub` 恒等于 `person_id`，终身不变。
- `external_identity` 唯一键是四位组 `(source_system, id_type, external_scope, external_id_norm)`；钉钉固定落两行（`user_id` + `corpId`、`union_id` + `app_scope`）。
- 鉴权只认**当前会话的 persona**，不得把多 persona 权限拼成"超级身份"，不得由应用自行切换身份。
- 所有查询强制带 `tenant_id`；`corpId` 只能从 token 取，**不信任前端传参**。
- 身份源差异只允许出现在 `src/broker/connectors/`；核心目录/策略层只认 `external_identity` 四位组，**不得出现 `corpId`/`unionId`/`openid` 等单一来源字段**。钉钉与微信同层，先做钉钉只是排期，不是架构特权。
- 手机号只存 `phone_hash` + 脱敏串，禁止明文当查询键；**禁止运行期按手机号自动匹配/合并**（二次放号会直接导致账号被接管）。唯一例外：导入期同一手机号归并为同一 `person`，必须留 `source_batch_id` 与人工复核记录，且不得据此合并两个已有账号。
- 首次进入只允许「一次性认领码」（短信实现默认关闭，见 `docs/登录与账号设计.md` §11.2）。**不得**用「姓名 + 手机号」或「学号 + 证件后 4 位」做首次绑定——家长姓名全空、学号实为班内序号，两条路在真实数据上都不成立。
- 空值用 `NULL`，不用空字符串——空串会污染唯一索引，导入层就要拦住。
- 钉钉应用 token 按 `clientId` 分桶缓存、提前 5 分钟刷新；**禁止每请求换 token**。
- `state` 一次性、Redis 存 5 分钟；`authCode` 只能用一次；事件按 `EventId` 去重，按 `(corp_id, user_id, version)` upsert。
- 审计日志留存 ≥ 6 个月、独立存储，跟随业务库清理即违规；token / secret / 断言不得写日志，也不得走 URL 参数。
- 家长端上线即会导入学生与家长数据：未成年人信息按 PIPL 第 31 条与第 55 条处理——首次绑定页独立勾选监护人同意并留痕版本/时间，上线前完成 PIA；`03-合规基线确认单.md` 的 C-04 必须回填为选项 C（涉及且上线），不能再用"延后"默认值。
- 测试数据必须脱敏：不得出现真实校名、人名、手机号、IP、域名或真实通讯录导出。

完整清单见 `05-统一接入规范（草案）.md` §4.4，别只依赖本节。

## 登出是验收主线，不是一个功能点

- 只认 **L1–L5 分层 + 每个应用的"最大残留秒数"**（05 §3.1）。"已支持单点登出"不算结论，必须给数字。
- access token TTL 默认 ≤ 300 秒；L5 的残留就等于 TTL，调大 TTL 等于调大登出残留。
- BC 登出端点：只收 `POST` 表单字段 `logout_token`，JWKS + RS256 验签，校验 `iss` / `aud` / `events`，**拒绝带 `nonce` 的 token**，5 秒内清完，同 `jti` 幂等。它是服务器到服务器调用，不能要 Cookie、不能要 CSRF token。

## 技术栈与组件边界

| 部分 | 实现 | 说明 |
|---|---|---|
| 核心 IdP | Keycloak 26.x | OIDC/SAML 签发 + 唯一会话权威；只做**扩展（SPI）**，不要 fork 改源码 |
| 身份源适配层 | 自研 `sasu-broker`，Node 20+ | 核心（目录/策略/审计）与来源无关；connector 层实现 `connectors/dingtalk`（首个，认证 + 通讯录/家校 + 事件 + 免登）与 `connectors/wechat`（延后，仅认证）；入口 `/auth/dingtalk/{scan,freeLogin,sns}`、`/callback/dingtalk/stream` |
| CAS 门面 | Apereo CAS 7（Gradle overlay） | 仅当存量 CAS 系统 > 5 个才引入 |
| 目录库 + 审计 | PostgreSQL 15+ | 表结构见报告 §7.2 |
| 缓存/去重 | Redis | state、限流、事件去重 |
| 零信任 PEP | Pomerium（或 APISIX + OIDC） | L4 兜底，≤30 秒 |
| 构建环境 | JDK 17/21、Gradle 8.x、Node 20+、Docker | 见 README「开发环境」 |

## 阶段边界（别提前干后面的活）

- **Phase 1**：核心 IdP、教师 SSO、3 个试点应用、审计日志、账号模型落地。
- **Phase 2 才做**：CAS 门面接全量、零信任网关、登出编排、手机号并轨、**家长端（多孩 / 选身份，排在教师侧验收之后）**。
- **Phase 3 可选**：学生端（无权威学籍号，暂不做）、区级对接、OpenFGA。
- 学校已确认"家长端本期上线 + 多孩 + 登录后选择身份"（2026-11-20）：**家长端不再是 Phase 3 可选项**，但排在教师侧里程碑之后，不得为它牺牲教师 SSO 的验收（登出秒数）。学生本人账号仍不做。
- **微信扫码确定要做，但延后**（2026-11-20）：不在 Phase 1/2 承诺，本期只留接入点与数据模型（`WECHAT_ENABLED=false`），等学校开放平台资质与排期确定后再做。
- CAS 是否引入取决于 Phase 0 盘点结果（≤3 个不引 / >5 个必引 / 4–5 个看改造意愿），未确认前不要搭 CAS 门面。

## 未决项的兜底约定（老师审阅未回时按此实现）

`docs/用户流程说明-待审阅.md` §11 共 9 项（1–8 为学校问卷原有事项，第 9 项「家长端」为 2026-11-20 追加），两份文档编号一致。其中**第 4、9 项已获学校书面答复（2026-11-20：登录后选择身份、多孩、家长端本期上线）**，其余仍无回复。第 3 项（微信扫码）由项目侧定为**"要做，但延后"**，学校只需确认开放平台资质，不再问是否要做。未答复项**不得替学校拍板**，一律按"可回退的兜底取值"实现，并在代码里留切换点。

| 未决项 | 兜底取值 | 必须留的切换点 |
|---|---|---|
| 首次凭证 | **认领码**（不接短信） | `ClaimProvider` 接口；短信实现留空类 + 开关 |
| 短信网关 | **不接** | 配置项 `SMS_ENABLED=false`，关闭时不加载实现 |
| 家长端 | **已答复：本期上线**（2026-11-20）；排在教师侧里程碑之后 | `FEATURE_PARENT_PORTAL=true`，仅用于灰度放量，**不得置 false 关闭功能**；`guardian_relation` 照建 |
| 微信扫码 / 微信内免密 | **确定要做，但延后**（非本期） | 本期 `WECHAT_ENABLED=false`；`sasu-broker` 预留 `wechat` 接入点，`external_identity.source_system='wechat'` 可用；依赖学校开放平台资质 |
| 钉钉免登 | **做**（教师侧） | 可见范围受限时退化为密码登录，不报错阻塞 |
| 教师兼家长切换 | **已答复：登录后由用户选择身份，不设默认** | 切换器必做（`FEATURE_PERSONA_SWITCH=true`）；`DEFAULT_PERSONA` 留空 |
| 多孩家长 | 一个账号 + N 条 `guardian_relation`，登录后选孩子 | 不得按孩子拆账号/persona；当前孩子上下文随会话走，越权访问他人孩子返回 403 |
| 应用按身份可见 | **不区分，全部可见** | `app_registry.allowed_personas` 字段默认 `NULL`（= 所有人） |
| 无手机号员工 | **不纳入登录，不阻塞导入** | `login_disabled_reason='no_identifier'`，管理端可列出 |
| 账号问题负责人 | 留 `待填` | — |
| 登出能力 | 先做 **L1 + L5**，L3 按应用逐个补，L4 待 Phase 2 | 每类应用都记实测残留秒数，不写"已支持" |

**兜底原则**：未答复项默认关闭新能力、保留数据模型与接口、配置项可打开；**已答复项（第 4、9 项：身份选择、多孩、家长端上线）按确认值实现，不允许再用开关关掉**。任何取值都要能一行配置切回，**不得写死成删不掉的假设**。

> 完整对照见 `docs/登录与账号设计.md` §11（编号与学校问卷完全一致，第 9 项为追加的家长端）；**两处冲突以该文档为准**。学校回复后，先改文档再动代码，两处同步。

## 文档规则（仍然有效）

- 全部产出用简体中文，与用户交流也用简体中文。
- `README.md` 是唯一索引：新增/改名文档必须同步其「文档索引」表。
- 新文档开头照抄元信息引用块：上级文档/相关章节、版本、日期（`YYYY-MM-DD`）；03/04 另有编号 `SASU-P0-0x`。
- 表格空位写 `待填`（等回填）或 `待证实`（有传闻无出处），不留空、不写"暂无"。
- 这些文档是发给学校/厂商签字评审的正式材料，不要整篇重写，保留章节编号与措辞。

## 已知过期表述（以新结论为准，改到就顺手修）

- **等保 = 不定级**（README 决策 8、03 的 C-01，2026-11-18 学校确认）。报告 §10、§16 R7、`phase0/00-README.md` §5 第 7 条与 §6.4 的过期表述已于 2026-11-19 统一修正，并标注"本期不适用 / 已关闭 / 若改判则如何"。
- 03 的 M2–M7 组合仍以"三级"为前提保留，那是**假如改判断级时的参考**，不是当前路径；当前基准是 M1。
- 结论：不强制双因素，但**密码兜底必须保留**（钉钉 API 变更或应用被回收时的唯一退路；短信仅在接网关后可用，见报告 R9）。
- 判断 Phase 0 是否完成看 `00-README.md` §2 出口清单，不要凭文档数量下结论。
