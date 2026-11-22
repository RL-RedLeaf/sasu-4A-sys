# SASU Keycloak Realm

> 上级文档：[README](../../README.md) ｜ 相关模块：[keycloak-spi](../../keycloak-spi/README.md) ｜ 版本：v0.1 ｜ 日期：2026-11-20
> 实测版本：Keycloak 26.0.7 + JDK 17（Minecraft runtime）+ 独立 H2 临时库

`sasu-realm.json` 是从真实联调实例导出的 realm 配置，已做以下清洗：

- 没有真实用户；只保留 `service-account-sasu-broker-admin`（`realm-management` 角色为
  `manage-users`、`view-users`）与 `service-account-sasu-task-system-admin`（同权限，
  供站点"逐会话踢人"Admin client 使用）；
- broker URL、内部 token、Admin client secret 全部改为 `${SASU_*}` 占位符；
- `sasu-portal` 只保留生产示例回调和本地开发回调 `http://127.0.0.1:5173/*`；
- `sasu-task-system` 为教师/管理员 OIDC 试点：confidential client、授权码 + PKCE、
  后端通道登出；回调、登出回跳和 client secret 全部使用环境占位符；
  **不含 client roles，也不含 roles mapper**（2026-11-21 起 Keycloak 对该 client 只认证，
  站点授权由站点本地 `sso_access` 名单决定）；
- 不包含客户端私钥、SMTP 密码或真实通讯录数据。

## 导入

> **Keycloak 不会展开 `${...}` 占位符**。导入前必须先把占位符渲染成临时文件
> （不要提交渲染结果），否则 Keycloak 会以
> “Backchannel logout URL is not a valid URL / A redirect URI is not a valid URI” 拒绝导入。

先在当前进程设置五项环境变量，再执行：

```powershell
$env:SASU_BROKER_URL = "http://sasu-broker:8080"
$env:SASU_INTERNAL_API_TOKEN = "<至少 32 位随机串>"
$env:SASU_BROKER_ADMIN_CLIENT_SECRET = "<Keycloak service account secret>"
$env:SASU_TASK_SYSTEM_ORIGIN = "https://tasks.example.edu.cn"
$env:SASU_TASK_SYSTEM_CLIENT_SECRET = "<sasu-task-system client secret>"
$env:PILOT_ORIGIN = "https://pilot.example.edu.cn"
$env:SASU_PILOT_DEMO_CLIENT_SECRET = "<sasu-pilot-demo client secret>"
$env:JBG_PILOT_ORIGIN = "https://jbg.example.edu.cn"
$env:SASU_JBG_PILOT_CLIENT_SECRET = "<sasu-jbg-admin client secret>"
$env:SASU_SITE_ADMIN_CLIENT_SECRET = "<sasu-task-system-admin service account secret>"

$rendered = Join-Path $env:TEMP "sasu-realm.rendered.json"
$realm = Get-Content -Raw "keycloak/realm/sasu-realm.json"
$map = @{
  "`${SASU_BROKER_URL}" = $env:SASU_BROKER_URL
  "`${SASU_INTERNAL_API_TOKEN}" = $env:SASU_INTERNAL_API_TOKEN
  "`${SASU_BROKER_ADMIN_CLIENT_SECRET}" = $env:SASU_BROKER_ADMIN_CLIENT_SECRET
  "`${SASU_TASK_SYSTEM_ORIGIN}" = $env:SASU_TASK_SYSTEM_ORIGIN
  "`${SASU_TASK_SYSTEM_CLIENT_SECRET}" = $env:SASU_TASK_SYSTEM_CLIENT_SECRET
  "`${PILOT_ORIGIN}" = $env:PILOT_ORIGIN
  "`${SASU_PILOT_DEMO_CLIENT_SECRET}" = $env:SASU_PILOT_DEMO_CLIENT_SECRET
  "`${JBG_PILOT_ORIGIN}" = $env:JBG_PILOT_ORIGIN
  "`${SASU_JBG_PILOT_CLIENT_SECRET}" = $env:SASU_JBG_PILOT_CLIENT_SECRET
  "`${SASU_SITE_ADMIN_CLIENT_SECRET}" = $env:SASU_SITE_ADMIN_CLIENT_SECRET
}
foreach ($key in $map.Keys) { $realm = $realm.Replace($key, $map[$key]) }
Set-Content -LiteralPath $rendered -Value $realm -Encoding utf8

$env:JAVA_HOME = "C:\Users\guyuh\AppData\Roaming\.minecraft\runtime\java-runtime-gamma-snapshot"
& "<KEYCLOAK_HOME>\bin\kc.bat" import --file $rendered --optimized
```

渲染后的 `sasu-realm.rendered.json` 只允许放在仓库外临时目录；不要写回仓库、
不要提交，也不要把真实 secret 留在 shell 历史或日志里。

本机沙箱若用自定义 H2 URL，必须保留 `NON_KEYWORDS=VALUE`；这是 Keycloak 26.0.7
H2 迁移的需要，不是业务配置。

## 导入后检查

1. `Realm settings → Login`：`loginTheme=sasu`，`browserFlow=sasu-browser`；
   `sasu-browser forms` 的顺序应为 `sasu-ticket` → `sasu-login` →
   `sasu-persona-selector`；
2. `sasu-claims` scope 含 `sasu-claims` 与 `sasu-portal-audience` mapper；
3. `sasu-broker-admin` 的 service account 已绑定 `manage-users`、`view-users`；
4. `VERIFY_PROFILE` required action 为 disabled；
5. `sasu-portal` 的 redirect URI / web origin 不含测试专用地址，生产回调按实际域名替换。
6. `sasu-task-system` 的 redirect URI、post logout URI、backchannel logout URL 均指向
   实际站点 origin，且 `defaultClientScopes` 含 `sasu-claims`。
7. `Clients → sasu-task-system → Roles` 页签**应为空**，client 上**不存在**
   `task-system-client-roles` mapper（2026-11-21 已删除，站点改用本地 `sso_access`
   名单授权）。若导出/导入后出现这两个角色或该 mapper，说明混入了旧版配置，必须删除。

`sasu-broker-admin` 的 secret 只从部署环境注入，不得回填到本文件或 Git。

## 试点应用 client：`sasu-task-system`

| 项 | 值 / 说明 |
|---|---|
| 用途 | `sasu-task-system` 的教师、管理员统一认证试点；学生本地登录不在本 client 范围 |
| 客户端类型 | confidential（`publicClient=false`），`client-secret`，仅标准授权码流 |
| PKCE | `S256` 必填 |
| redirect URI | `${SASU_TASK_SYSTEM_ORIGIN}/api/v1/auth/sso/callback`；本机仅保留 `http://localhost:5173/api/v1/auth/sso/callback` |
| post logout URI | `${SASU_TASK_SYSTEM_ORIGIN}/login`；本机保留 `http://localhost:5173/login` |
| backchannel logout | `${SASU_TASK_SYSTEM_ORIGIN}/api/v1/auth/backchannel-logout` |
| 默认 scope | 含 `sasu-claims`（`sub` / `active_persona` / `current_student_id` / `tenant_id` 等） |
| client roles | **无**：Keycloak 只认证；站点准入/角色由站点本地 `sso_access` 名单决定，不得在 Keycloak 分配站点角色 |
| secret | 仅由 `${SASU_TASK_SYSTEM_CLIENT_SECRET}` 注入，禁止写入 realm JSON 或 Git |

## 试点应用 client：`sasu-pilot-demo`（第 2 个 OIDC 试点）

| 项 | 值 / 说明 |
|---|---|
| 用途 | 最小 SSR 应用（独立仓库 `sasu-pilot-demo`），验证授权码 + PKCE + nonce + Back-Channel Logout 全链路 |
| 客户端类型 | confidential（`publicClient=false`），`client-secret`，仅标准授权码流 |
| PKCE | `S256` 必填 |
| redirect URI | `${PILOT_ORIGIN}/callback` |
| post logout URI | `${PILOT_ORIGIN}/` |
| backchannel logout | `${PILOT_ORIGIN}/backchannel-logout`（校验口径见 05 §3.3：拒 nonce、events、jti 幂等、sid/sub 至少其一） |
| 默认 scope | 含 `sasu-claims`（页面展示 `sub` / `active_persona`） |
| client roles | **无**：Keycloak 只认证；demo 不做授权 |
| secret | 仅由 `${SASU_PILOT_DEMO_CLIENT_SECRET}` 注入，禁止写入 realm JSON 或 Git |

## 试点应用 client：`sasu-jbg-admin`（第 3 个试点 spike）

| 项 | 值 / 说明 |
|---|---|
| 用途 | 揭榜挂帅·后台最小重建 spike（独立仓库 `sasu-jbg-admin-pilot`），验证旧自研应用按标准 OIDC 改造的可行性 |
| 客户端类型 | confidential（`publicClient=false`），`client-secret`，仅标准授权码流 |
| PKCE | `S256` 必填 |
| redirect URI | `${JBG_PILOT_ORIGIN}/callback` |
| post logout URI | `${JBG_PILOT_ORIGIN}/` |
| backchannel logout | `${JBG_PILOT_ORIGIN}/backchannel-logout`（05 §3.3 全口径） |
| 默认 scope | 含 `sasu-claims` |
| client roles | **无**：Keycloak 只认证；角色由应用侧写死测试映射（sub→TEACHER/ADMIN），未映射拒绝 |
| secret | 仅由 `${SASU_JBG_PILOT_CLIENT_SECRET}` 注入，禁止写入 realm JSON 或 Git |

`SASU_TASK_SYSTEM_ORIGIN` 只写到 origin（如 `https://tasks.example.edu.cn`），不要带
末尾 `/`；URL 拼接依赖该约定。真实站点的 client secret 由部署环境单独下发。

## 会话终止专用 client：`sasu-task-system-admin`（2026-11-22 新增）

| 项 | 值 / 说明 |
|---|---|
| 用途 | 站点"管理员踢出该用户全部会话"：站点后端以 `client_credentials` 调 Admin API，**逐 `sid` 调动作 B**（`DELETE /admin/realms/sasu/sessions/{sid}`） |
| 为什么不走动作 A | Keycloak 26.0.7 的 `POST users/{id}/logout`（动作 A）在同一用户多会话时 backchannel logout 只投 1 个、其余丢失且无重试，dev/H2 与 prod/MySQL 均复现（见 Keycloak联调记录 §2.6）；动作 B 定向撤销可靠 |
| 客户端类型 | confidential，`serviceAccountsEnabled=true`，`standardFlowEnabled=false`（纯 service account，无浏览器流） |
| 权限（最小化） | service account 绑 `realm-management` 的 `view-users` + `manage-users`（仅此两项，够 DELETE sessions） |
| 与 OIDC client 关系 | **不复用** `sasu-task-system`：登录 client 无 Admin 权限；admin client 不参与登录/签发 |
| redirect / web origins / BC | 均为空——纯服务间 client，无浏览器交互、无 backchannel logout |
| secret | 仅由 `${SASU_SITE_ADMIN_CLIENT_SECRET}` 注入，禁止写入 realm JSON 或 Git |

### 准入唯一依据：站点本地 `sso_access` 名单（2026-11-21 起）

站点不再维护 `sasu_person_id` 人工绑定；教师/管理员首次 SSO 登录时由站点按
ID token 的 `sub` 自动建号（JIT）。**能否进入站点只看站点本地 `sso_access` 名单：**

- Keycloak 只负责认证：校验 `sub`（= `person_id`）与 `active_persona=staff`，
  并提供会话 `sid` 与后端通道登出；
- 教师/管理员由站点管理员在站点后台维护 `sso_access`
  （`person_id` + `role`（`TEACHER`/`ADMIN`）+ `status`（`ACTIVE`/`DISABLED`））；
- 名单中没有该 `person_id` 或状态非 `ACTIVE`：站点返回 403「未开通任务平台」，不会建号；
- **不要在 Keycloak 给任何用户分配 `sasu-task-system` 的 client roles**：realm 已删除
  `task-system-teacher` / `task-system-admin` 与 `task-system-client-roles` mapper，
  重新导出/导入后也不应出现它们；SPI 的 `SasuUserAdapter` 保持只读，
  不得为了让联邦用户可带角色而放宽 SPI。

角色变更在用户**下一次 SSO 登录**时同步到站点本地 `users.role` 并写审计；
已签发的站点会话仍按本地角色授权。撤权时在站点删除/禁用 `sso_access`，
必要时再在 Keycloak 终止该用户会话，或等待站点 SSO 会话最长 1800 秒过期。

broker 侧如需把票证直接带回 Keycloak，可配置 `KEYCLOAK_LOGIN_URL`；模板必须
包含 `{sasu_ticket}` 占位符。该配置不属于 realm JSON，也不得写入真实域名或
secret。
