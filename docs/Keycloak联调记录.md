# Keycloak 联调记录

> 上级文档：[统一身份认证平台调研报告](统一身份认证平台调研报告.md) ｜ 相关模块：[keycloak-spi](../keycloak-spi/README.md) ｜ 版本：v0.1 ｜ 日期：2026-11-20
> 目的：记录真实 Keycloak 26.0.7 的验证方法、结果与未覆盖边界，避免把 mock 测试当成生产联调。

---

## 1. 工具链与方法

| 项 | 实际使用 | 说明 |
|---|---|---|
| Keycloak | 26.0.7 官方发行包 | 解压在 `%TEMP%`，没有 fork 源码；只安装 `sasu-keycloak-spi` |
| JDK | `%APPDATA%\.minecraft\runtime\java-runtime-gamma-snapshot`（17.0.8） | 沿用项目已声明环境，**未安装新 JDK** |
| Gradle | `D:\gradle-8.11.1\bin\gradle.bat`（8.11.1） | **未使用 `gradlew`，未下载 wrapper** |
| Keycloak 源码核对 | GitHub `26.0.7` tag / 本地 `javap` | 核对 `SubMapper` 优先级、`TokenManager.initToken` 的 `sid`、主题打包要求、SPI 接口签名 |
| broker mock | Node `http`，仅测试用 | 返回虚构 person/persona/孩子数据；真实通讯录没有进入仓库 |
| 验证脚本 | Node + Keycloak Admin REST / OIDC 端点 | 验证登录、认领码、切换、refresh、CORS、Admin 会话终止 |

Keycloak 运行方式：

```powershell
$env:JAVA_HOME='C:\Users\guyuh\AppData\Roaming\.minecraft\runtime\java-runtime-gamma-snapshot'
Copy-Item keycloak-spi\build\libs\sasu-keycloak-spi-0.1.0.jar "<KEYCLOAK_HOME>\providers\" -Force
& "<KEYCLOAK_HOME>\bin\kc.bat" build
& "<KEYCLOAK_HOME>\bin\kc.bat" start-dev --http-port=8081 --hostname-strict=false
```

## 2. 已验证的结果

| 用例 | 结果 |
|---|---|
| 教师手机号 + 密码 | 登录成功；token `sub=person_id`，不是 `f:<component>:...` |
| 家长登录 | `active_persona=guardian`，`current_student_id` 与实际选择一致 |
| 首次认领码 | 首次成功消费并设置密码；同一认领码第二次被拒绝 |
| 认领后密码登录 | 使用新密码正常登录，`sub` 保持不变 |
| 教师切家长 | `switch-persona` 返回 200、`residualSeconds=300`、`next=refresh_token` |
| 家长切孩子 | 同一 `sub` 下只改变 `current_student_id` |
| refresh 后 claims | 新 access token 的 `persona_id` / `active_persona` / `current_student_id` 已更新 |
| 越权 persona | 403；错误响应带 CORS 头 |
| 非 guardian 带 `studentId` | 400；错误响应带 CORS 头 |
| 预检 OPTIONS | 200，允许已登记的浏览器 origin |
| Admin 动作 B | `DELETE /admin/realms/sasu/sessions/{sid}` 返回 204，会话消失 |
| Admin 动作 A | exact `username=person_id` 查到 `f:<component>:<person_id>`，`POST /users/{id}/logout` 返回 204 |
| Admin 动作 C | `POST /admin/realms/sasu/logout-all` 返回 200 |
| realm 导入 | 独立 H2 执行 148 个 change set 成功；`realm=sasu`、`loginTheme=sasu`、`browserFlow=sasu-browser`、TTL=300 |
| realm 导入（票证版） | 新 jar 注册 `sasu-ticket` 后再次导入成功；`sasu-browser forms` 为 `sasu-ticket` → `sasu-login` → `sasu-persona-selector` |

### 2.1 票证登录 E2E（2026-11-20）

命令：`npm run e2e:ticket`。脚本用 `tests/helpers.ts` 的 PGlite harness 在
`127.0.0.1:18080` 起 broker，把 Keycloak 26.0.7 复制到 `%TEMP%\sasu-e2e-<随机>`，
导入 realm 后以 `start-dev --http-port=8081 --optimized` 启动；所有请求使用 public
client 的 S256 PKCE，不访问外网。成功时删除临时目录，失败时保留供诊断。

| 用例 | 期望 | 实际 | 结论 |
|---|---|---|---|
| 单 persona 教师凭 ticket | 302 到 `redirect_uri`，换 token 后 `sub=person_id`、`active_persona=staff`、无 `current_student_id` | 通过；16/16 断言全过 | PASS |
| 同一 ticket 第二次使用 | 停在登录页错误，不签发 code | 200 登录页，显示“登录票证无效或已过期” | PASS |
| 过期 ticket | 停在登录页错误，不签发 code | 200 登录页，无 code | PASS |
| 不带 `sasu_ticket` | 普通登录页 200；手机号 + 密码可完成登录 | 200 表单；密码登录 302 拿 code，token `sub` 正确 | PASS |
| 教师兼家长 ticket | 出现 persona 选择页，选择后签发对应身份 | 200 + staff/guardian 两项；选 staff 后 token `active_persona=staff` | PASS |
| 家长 persona | 选择 guardian 后进入孩子选择或单孩子自动完成 | 单孩子自动完成，token `active_persona=guardian` 且 `current_student_id` 正确 | PASS |
| 日志明文 | Keycloak 控制台/文件日志不含 `sasu_ticket` 明文 | 0 次 | PASS |

`sasu-ticket` 保持 **REQUIRED + 无票 `context.success()`**：实测无票时会继续进入
`sasu-login`，没有提前结束 forms 子流，因此本轮未改语义。兑换失败统一回登录页错误，
未出现 500 或身份存在性泄露。

**日志观察**：Keycloak 26.0.7 默认控制台与 `data/log` 未打印 `sasu_ticket` 查询参数。
这不等于代理层安全；部署必须让反向代理 access log 与 Keycloak 自身访问日志对
`sasu_ticket` 脱敏或不记录（例如 nginx `map $arg_sasu_ticket $sasu_redacted { default "[REDACTED]"; }`
后重写 `$request`，或在网关直接丢弃该参数）。60 秒 TTL + 单次消费只是纵深防御，
不能替代日志治理。

`aud` 最初只有 `account`，通过 `sasu-claims` scope 的 audience mapper 加入
`sasu-portal` 后，access token 的 `aud` 同时包含 `sasu-portal` 与 `account`。

### 2.2 试点应用 client：`sasu-task-system`（未联调）

realm 中新增 confidential client `sasu-task-system`，供 SASU 校园任务平台的教师/管理员
OIDC 试点使用。学生仍走站点本地登录，家长在该站点没有角色，不纳入本期映射。

| 项 | 配置 |
|---|---|
| 协议 / 流 | OpenID Connect，authorization code |
| 客户端认证 | `client-secret`（服务端保存） |
| PKCE | `S256` |
| access token TTL | 300 秒 |
| redirect URI | `${SASU_TASK_SYSTEM_ORIGIN}/api/v1/auth/sso/callback`；本机 `http://localhost:5173/api/v1/auth/sso/callback` |
| post logout URI | `${SASU_TASK_SYSTEM_ORIGIN}/login`；本机 `http://localhost:5173/login` |
| backchannel logout | `${SASU_TASK_SYSTEM_ORIGIN}/api/v1/auth/backchannel-logout` |
| 默认 scope | `sasu-claims`（含 `sub` / `active_persona` / `current_student_id` / `tenant_id` 等） |
| 敏感值 | `SASU_TASK_SYSTEM_ORIGIN` + `${SASU_TASK_SYSTEM_CLIENT_SECRET}` 占位符，无真实 secret |

用途与映射边界（2026-11-21 更新：授权改由站点本地名单决定）：

- Keycloak 对 `sasu-task-system` **只做认证**：校验 `sub`（= `person_id`）、
  `active_persona=staff` 与会话 `sid`；不再承载站点授权；
- 站点准入与角色由站点本地 `sso_access` 名单决定（`person_id` → `TEACHER`/`ADMIN` +
  `ACTIVE`/`DISABLED`）；名单中没有该 `person_id` 或状态非 `ACTIVE` → 站点 403；
- 站点业务角色仍取本地 `users.role`，不把 Keycloak persona 当业务角色；
- **不要再给联邦用户分配 `sasu-task-system` 的 client roles**：realm 已删除
  `task-system-teacher` / `task-system-admin` 与 `task-system-client-roles` mapper，
  SPI 的 `SasuUserAdapter` 保持只读（本轮不再尝试让联邦用户可写角色）；
- persona 非 staff 或账号已禁用时，站点同样返回 403。

**未联调项**：真实浏览器授权码回跳、站点对 ID token/JWKS 的验签、Keycloak 到站点
`backchannel-logout` 的实际投递与 5 秒内失效、站点应用会话 TTL/本地登出跳转，均尚未在
真实 Keycloak + 站点 MySQL 环境中验证；本期不得把 mock 单测写成 L3 实测结论。

### 2.4 client roles 已从 realm 删除（2026-11-21 决策）

上一轮为站点准入在 `sasu-task-system` 上引入的 `task-system-teacher` /
`task-system-admin` 两个 client role 与 `task-system-client-roles` mapper
（`oidc-usermodel-client-role-mapper`）**已从 realm JSON 删除**：

- 原因：联邦用户的角色映射落在 Keycloak 本地存储这条路走不通（见 §2.5 阻塞），
  且站点不应依赖 Keycloak 承载业务授权。2026-11-21 起站点改为本地
  `sso_access` 名单（`person_id` + `role` + `status`）决定
  准入与角色，Keycloak 只认证。
- 因此 **不要再给任何用户分配 `sasu-task-system` 的 client roles**，也不要在
  client 上重建 `roles` mapper；ID token 中不会出现站点授权声明，站点也不再读取。
- `roles` client scope 仍会写出 `resource_access.<client>.roles`（恒为空），
  站点不把它当准入依据。

JIT 边界（不变）：

- **建号只发生在站点**：`completeLogin` 校验 ID token 后按 `sub` 查本地用户，
  找不到才创建；Keycloak/broker 不感知站点用户表，也不代建号。
- 并发首登由站点 `users.sasu_person_id` 唯一约束兜底：冲突后重查并复用，不产生第二条。
- 撤权以站点 `sso_access` 为准：删除或禁用名单后，用户下一次登录被 403；
- SPI 的 `SasuUserAdapter` 保持只读，本轮不修改 SPI 角色写方法。

### 2.3 查询参数日志边界（上线硬要求）

`sasu_ticket` 与 `id_token_hint` 均由协议使用，不能为了消除 URL 参数而改协议；
但任何访问日志、代理日志、错误上报或埋点都不得记录其明文。

- 反向代理 access log 禁止使用 `$request`、`$request_uri`、`$args` 或原始 Referer，
  应使用不含 query string 的格式：

```nginx
log_format sasu_safe '$remote_addr - $remote_user [$time_local] "$host" '
                     '"$request_method $uri $server_protocol" $status $body_bytes_sent '
                     '"$http_user_agent"';
access_log /var/log/nginx/access.log sasu_safe;
```

- Keycloak 生产环境必须关闭 HTTP access log，或移除日志 pattern 中的原始请求行
  `%r` 与 query string `%q`；不得把 `/realms/.../login?...sasu_ticket=...` 或
  `/realms/.../logout?...id_token_hint=...` 写入日志。
- 站点应用只允许在 `Cache-Control: no-store` 的登出响应中返回 `endSessionUrl`，
  随后由浏览器一次性跳转；不得写日志、浏览器存储或前端埋点。
- 上线核查必须同时覆盖 Keycloak 前置代理、Keycloak 自身日志和站点前置代理；
  只改其中一层不算通过。

## 3. 关键实现结论

- Keycloak 是唯一会话权威；broker 没有任何本地签名密钥、`token_revocation` 或第二套 session。
- 身份切换只写 Keycloak `UserSessionModel` notes，客户端用 refresh token 重签；旧 access token 的残留上限仍是 access TTL（≤300 秒）。
- Admin API 的外部存储 user id 形如 `f:<component>:<person_id>`。动作 B 必须使用 realm session 端点；动作 A 需要 exact username 查询，且冒号不能 URL-encode 成 `%3A`。
- `SasuUserStorageProvider` 必须实现 `UserQueryProvider` 的 exact username 查询，否则 Admin API 无法反查 federated user。
- `VERIFY_PROFILE` 必须 disabled；federated user 姓名/邮箱为空时，否则登录会进入资料补全页。
- 主题必须打包 `META-INF/keycloak-themes.json`，login 主题才会被 Keycloak 识别。
- `SasuTicketAuthenticator` 只读取 `sasu_ticket` 并向 broker 兑换；无票证时放行到密码登录，兑换失败回登录页错误，不信任浏览器传来的 `person_id`/`tenant_id`。

## 4. 尚未覆盖

- 钉钉扫码、钉钉免登、钉钉通讯录事件：**未联调**；
- 票证的浏览器端到端登录：**已跑脚本化 E2E**（见 §2.1）；真实浏览器 UI 与代理链路仍未实测；
- 微信扫码/微信内免密：本期 `WECHAT_ENABLED=false`，只保留 broker `wechat` 接入点和数据模型；
- CAS 门面：未启动；
- PostgreSQL 生产库、Redis、mTLS/零信任网关：未在本机验证；
- L4 零信任踢人：留到 Phase 2；当前只有 L1 + L5，残留按 access TTL 记录。

## 5. 配置边界

`keycloak/realm/sasu-realm.json` 中的所有真实值已替换为环境变量占位符：

> **导入前必须先渲染占位符。** 2026-11-21 实测：Keycloak 26.0.7 **不会**展开
> `${SASU_*}`；直接 import 会报
> `Backchannel logout URL is not a valid URL; A redirect URI is not a valid URI`。
> 正确做法见 `keycloak/realm/README.md`：把五项占位符替换到仓库外临时文件后再
> `import --file <rendered>`。渲染文件不得提交。

### 2.5 站点 SSO 联调结果与阻塞（2026-11-21）

已实测（临时 Keycloak 26.0.7 + H2，端口 8082；broker 为 PGlite，端口 18080）：

| 检查项 | 结果 |
|---|---|
| realm 导入 | 修复 `roles.client["sasu-task-system"]` 与占位符渲染后导入成功 |
| 登录页 | 返回 `sasu-task-system` 登录表单 |
| 教师密码登录 | 触发 persona 选择页，返回 staff + guardian 两个身份 |
| token 交换 | 200；ID token 含 `sub` / `active_persona=staff` / `sid` |
| 站点回调 | 无 `roles` 时 302 到 `/login?sso_error=not_provisioned`，未 JIT 建号 |

**阻塞（2026-11-21 已按新方案关闭）**：用 Admin API 给联邦用户分配 `task-system-teacher` 时 Keycloak
返回 `unknown_error`，服务端日志为
`cn.edu.sasu.keycloak.SasuUserAdapter$ReadOnlyStorageException: SASU federated user storage is read-only`
（`ClientRoleMappingsResource.addClientRoleMapping` → `AbstractUserAdapter.grantRole`）。
真实 token 的 `roles` 为空，站点正确地拒绝准入。

**处理结论（不再修 SPI）**：不改 `SasuUserAdapter` 的只读约束，也不让联邦用户可写角色；
站点准入从"Keycloak client roles"改为**站点本地 `sso_access` 名单**（§2.4），
`task-system-teacher` / `task-system-admin` 与对应 mapper 已从 realm 删除。
Keycloak 对该 client 只认证（`sub` / `active_persona` / `sid`），授权由站点决定；
不得在站点放宽 sub 校验，也不得改按用户名/手机号匹配。
教师/管理员 SSO 在新授权模型下的真实 JIT 与踢人 `T_res` 仍以站点仓库本轮联调记录为准。
`SASU_BROKER_URL`、`SASU_INTERNAL_API_TOKEN`、`SASU_BROKER_ADMIN_CLIENT_SECRET`。
导入前按 `keycloak/realm/README.md` 设置；secret 不得提交。

### 2.6 站点真实浏览器验收与脚本 e2e 结果（2026-11-21）

功能分支合并回 main 后（4A `044515d`，站点 `97c11e8`），在便携 MySQL + Keycloak 26.0.7/H2（8082）
+ PGlite broker（18080）+ 站点 API/Vite（3000/5173）的完整真实链路上完成验收：

- `npm run e2e:task-system`：**19/20**。唯一 FAIL 是动作 A 的 T_res：本轮观测到一次
  backchannel 投递延迟 ≈124.5 秒（kick 08:16:59.351 → 会话撤销 08:19:03.865，超出脚本
  120 秒观测窗；期间角色变更/停用等站点内撤销路径全部正常）。判断为 dev 模式 Keycloak
  （H2）同一用户多会话并发投递的偶发延迟，待 prod 模式复核（见站点仓库
  `docs/Phase1-统一认证试点验收报告.md` §5/§9）。
- **2026-11-21 晚补充 → 2026-11-22 定案（最小复现）**：在完全隔离的独立拓扑上（Keycloak
  **8092** 独立实例/H2 + 站点 API 3002 + 独立库 sasu_bc + broker 18080，不与共享 8082 争用）
  用新增的 `scripts/e2e-bc-minimal.ts` 做了三层实验，**结论定案**：
  1. **单会话基线（10/10 PASS）**：每轮全新 H2、一个教师仅 1 次登录、sso_sessions 恰 1 行，
     动作 A 后 BC 全部 +0.45~0.58s 到达（jti 落账、撤销同步），T_res 0.45~0.58s。kick 延迟
     300ms/6s 交替（"会话过新"假设）无差异——**排除脚本选错会话、排除"会话过新"**。
  2. **多会话受控变体（0/4，异常 100% 复现）**：每轮 4 次登录（同一 KC 实例、同一用户）再
     动作 A：**每轮只到达 1/4 个 BC**（jti=1、1/4 撤销，被投递的会话随机），其余 3 个会话
     130 秒内 BC 永不到达、站点会话保持活。4 轮 × 4 会话 = 16 个会话仅 4 个 BC 投递。
  3. **动作 B 对照（4/4 PASS）**：`DELETE /admin/realms/sasu/sessions/{sid}` 定向撤销单个
     会话，BC 全部 +0.06~0.08s 到达并秒删。
  - **判定：Keycloak 26.0.7 dev/H2 的动作 A（users/{id}/logout）在一个用户存在多个用户
    会话时，backchannel logout 只对其中一个 client session 投递，其余丢失且无重试**。
    脚本选会话无误、站点处理无误（token 到达即秒删、全程 0 次拒绝）。与站点 e2e
    18/19/20 的异常签名完全一致（kick 后 +0.2s 恰有一个"已撤销会话"的 BC 到达）。
  - **对 Phase 1 的影响**：站点 L3 在"同一用户多会话 + 动作 A"场景未闭环，属 **Keycloak
    侧缺陷/限制**（版本 26.0.7、dev 模式、H2）；**prod 模式复核为上线前必做**，并建议
    prod 验收重点测"同一用户 2+ 会话 + 动作 A"。缓解选项（不在本轮实现）：站点侧已有
    本地 sid 清单，可改为逐会话调用 `DELETE /sessions/{sid}`（动作 B 路径已证可靠）。
  - 复现步骤：`scripts/e2e-bc-minimal.ts`（`E2E_SESSIONS_PER_ROUND=1/4`，独立库 sasu_bc，
    KEYCLOAK_HOME 指私有发行包，KC 8092 + API 3002）；证据 `/d/sasu-tmp/bc-minimal-run3.log`
    （10/10）与 `/d/sasu-tmp/bc-multi-run.log`（0/4 + 4/4 B 探针）。
  - 脚本改进（本轮随附）：站点 e2e Keycloak 端口参数化（默认 8092）、站点 API 地址参数化
    （`E2E_SITE_URL`）、端口占用守卫 + realm canary、`--log=file` 服务端日志直写、admin
    密码重置为种子值（共享 sasu_dev 的 admin 口令会被 break-glass 首登改密漂移）。
- 真实浏览器（Playwright，场景隔离上下文）16 场景全过；动作 A 踢人
  **T_res（HTTP）=0.78 秒、T_res（DB）=0.593 秒**，`sso_logout_jtis` 落回执
  （T0+0.595s）——L3 backchannel 在真实 KC→站点链路首次实测通过。
- 浏览器端另实测：L1 登出后 Keycloak 免密直通消失（end_session 确已终结会话）、
  粘性禁用、名单角色变更旧会话 401、`sasu_token` httpOnly+SameSite=Lax+1800 秒 TTL。
- 完整矩阵与证据（截图/请求日志/T_res 口径）见站点仓库 `docs/Phase1-统一认证试点验收报告.md`。
- **2026-11-22 prod 模式复核（`E2E_KC_MODE=prod-mysql`，`scripts/e2e-bc-minimal.ts` 新增分支）**：
  Keycloak 26.0.7 **`start --optimized`（production mode）+ MySQL 8.0.45 独立库 `kc_bc`**（专用账号
  `kc_bc@localhost` 仅本机；本机无 Postgres，未新装组件；5432 无监听），站点 API 3002（sasu_bc）
  + broker 18080，全程共用同一 KC 实例。矩阵：1 教师 × 4 会话 × 4 轮动作 A + 逐 sid 动作 B 全测段。
  - 动作 A：**4 轮全部只投递 1/4 个 BC**（jti=1；被投递会话随机；其余 3 个会话 130 秒窗口内
    BC 永不到达，R1 撤销 1/4、R2/R3 撤销 1/4、R4 撤销 0/4——投出的那份 jti 所属 sid 与站点活
    会话不匹配）。kick 延迟 300ms/6s 交替无差异，与 dev/H2 签名完全一致。
  - 动作 B：**逐 sid 4/4 全 PASS**，T_res 0.06–0.09 秒，jti 落账、站点会话秒删。
  - 杂音记录：R3B（异常轮探针）`DELETE /sessions/{sid}` 返回 404——动作 A 之后 KC 侧用户
    会话已终止、但 client 端 BC 未投递，sid 在 KC 已不存在而站点侧仍活，属动作 A 语义怪异的
    又一证据，不影响 B 段独立结论。
  - **判定（升级定案）**：**动作 A 多会话 BC 限制与 Keycloak 运行模式 / 存储无关**——dev/H2
    与 prod/MySQL 同症状。原"dev/H2 问题、待 prod 复核"假设不成立，**不是环境问题，是
    Keycloak 26.0.7 的产品行为/缺陷**（`users/{id}/logout` 在一个用户有多个用户会话时，
    backchannel logout 只对其中一个 client session 投递，其余丢失且无重试）。
  - **Phase 1 可执行踢人路径**：单会话场景动作 A 可用（10/10）；**多会话场景验收改用
    动作 B 逐 sid（`DELETE /sessions/{sid}`）或站点侧编排器**（站点已有本地 sid 清单，改为
    逐会话调动作 B 即可闭环，缓解改造不在本轮实现）。**不写"已修复"**。
  - 复现命令：`E2E_KC_MODE=prod-mysql E2E_ROUNDS=4 E2E_SESSIONS_PER_ROUND=4 E2E_B_ROUND=1
    KEYCLOAK_HOME=<私有发行包> E2E_SITE_URL=http://127.0.0.1:3002 node --import tsx
    scripts/e2e-bc-minimal.ts`；证据 `/d/sasu-tmp/bc-prod-run4.log`。
  - 复核边界（如实标注）：prod 指 **Keycloak production mode（--optimized，非 start-dev）+
    独立 MySQL 库**；仍为本机 HTTP（无 TLS、hostname-strict=false）、单机、MySQL 而非
    Postgres，不等于完整生产环境验收（HTTPS/代理/非 root DB 项见 Phase1 出口清单 §4）。
- **2026-11-22 站点踢人编排器实现与实测（缓解落地）**：站点（sasu-task-system）新增
  `POST /api/v1/admin/users/:id/revoke-sessions`——逐 sid 调动作 B + 事务内本地撤销
  全部 `sso_sessions` + `tokenVersion+1` + 审计（sid 脱敏前 8 位，partial 不谎报）；
  Keycloak 侧新增专用 Admin client `sasu-task-system-admin`（service account，
  `view-users`+`manage-users`，与 OIDC 登录 client 分离；realm README 见
  "会话终止专用 client"节）。
  - **真实矩阵 `scripts/e2e-site-session-kick.ts`（KC 8092 dev/H2 + 站点 3002 + broker
    18080）：13/13 PASS**——教师 4 个 SSO 会话 + 管理员 SSO 登录；kick 响应
    `revoked=4 / failed=0 / partial=false`、`tResSeconds=0.82`（≤5s）；教师 4 个会话
    下一次请求全 401；`sso_sessions` 全撤销、`token_version=1`、**BC 回执 4/4**；
    非 ADMIN 403；伪 sid（KC 404）→ not-found 计成功；对照 broker-admin 直调动作 B
    204 + 0.51s。证据 `/d/sasu-tmp/site-kick-run7.log`。**多会话 L3 踢人路径就此
    闭环（以动作 B 为准），动作 A 限制保留为已知产品行为、不写"已修复"。**
  - realm client 两个实测坑（已修，注意别回退）：
    1. `sasu-task-system-admin` 若配 `fullScopeAllowed=false` + 精简 `defaultClientScopes`，
       导入后 service account token **完全无角色**（`resource_access` 空、scope 空），
       DELETE 一律 403——已改回 `fullScopeAllowed=true` + realm 默认 scopes（与
       `sasu-broker-admin` 同构）；
    2. 站点侧 Admin client 凭据缓存跨 Keycloak 实例重启会 401（每轮全新 H2 → realm
       密钥变化）：`KeycloakAdminClient` 已实现 401 清缓存重取并重试一次的自愈逻辑。

