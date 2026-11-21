# SASU Keycloak Realm

> 上级文档：[README](../../README.md) ｜ 相关模块：[keycloak-spi](../../keycloak-spi/README.md) ｜ 版本：v0.1 ｜ 日期：2026-11-20
> 实测版本：Keycloak 26.0.7 + JDK 17（Minecraft runtime）+ 独立 H2 临时库

`sasu-realm.json` 是从真实联调实例导出的 realm 配置，已做以下清洗：

- 没有真实用户；只保留 `service-account-sasu-broker-admin`，其 `realm-management` 角色为 `manage-users`、`view-users`；
- broker URL、内部 token、Admin client secret 全部改为 `${SASU_*}` 占位符；
- `sasu-portal` 只保留生产示例回调和本地开发回调 `http://127.0.0.1:5173/*`；
- `sasu-task-system` 为教师/管理员 OIDC 试点：confidential client、授权码 + PKCE、
  后端通道登出；回调、登出回跳和 client secret 全部使用环境占位符；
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

$rendered = Join-Path $env:TEMP "sasu-realm.rendered.json"
$realm = Get-Content -Raw "keycloak/realm/sasu-realm.json"
$map = @{
  "`${SASU_BROKER_URL}" = $env:SASU_BROKER_URL
  "`${SASU_INTERNAL_API_TOKEN}" = $env:SASU_INTERNAL_API_TOKEN
  "`${SASU_BROKER_ADMIN_CLIENT_SECRET}" = $env:SASU_BROKER_ADMIN_CLIENT_SECRET
  "`${SASU_TASK_SYSTEM_ORIGIN}" = $env:SASU_TASK_SYSTEM_ORIGIN
  "`${SASU_TASK_SYSTEM_CLIENT_SECRET}" = $env:SASU_TASK_SYSTEM_CLIENT_SECRET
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
7. `Clients → sasu-task-system → Roles` 页签存在 `task-system-teacher` / `task-system-admin`
   （realm JSON 的正确位置是 `roles.client["sasu-task-system"]`，不是 client 对象内的
   `roles` 字段；写错会让 Keycloak 直接拒绝导入）；
   `Client scopes → dedicated`（或 client 的 Mappers）存在 `task-system-client-roles`，
   `claim.name=roles` 且 `id.token.claim=true`。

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
| client roles | `task-system-teacher`（教师）、`task-system-admin`（管理员）；ID token 的 `roles` 声明由专用 mapper 写入 |
| secret | 仅由 `${SASU_TASK_SYSTEM_CLIENT_SECRET}` 注入，禁止写入 realm JSON 或 Git |

`SASU_TASK_SYSTEM_ORIGIN` 只写到 origin（如 `https://tasks.example.edu.cn`），不要带
末尾 `/`；URL 拼接依赖该约定。真实站点的 client secret 由部署环境单独下发。

### 角色分配（准入唯一依据）

站点不再维护 `sasu_person_id` 人工绑定；教师/管理员首次 SSO 登录时由站点按
ID token 的 `sub` 自动建号（JIT）。**能否进入站点只看 Keycloak client role：**

- 教师：在 Keycloak 给该用户分配 `sasu-task-system` 的 `task-system-teacher`；
- 管理员：分配 `sasu-task-system` 的 `task-system-admin`；
- 两者都未分配：站点返回 403「未开通任务平台」，不会建号；
- 同时拥有两个角色时，以 `task-system-admin` 为准（管理员优先）。

分配路径（Keycloak 26 管理台）：`Users → 选择用户 → Role mapping → Assign role →
Filter by clients → sasu-task-system → 勾选 task-system-teacher / task-system-admin`。

角色变更在用户**下一次 SSO 登录**时同步到站点本地 `users.role` 并写审计；
已签发的站点会话仍按本地角色授权，不会被 token 中的角色即时改写。撤权时除移除
client role 外，还应在 Keycloak 终止该用户会话，或等待站点 SSO 会话最长 1800 秒过期。

ID token 的 `roles` 由 client 上的 `task-system-client-roles` mapper 写入；
若重新从管理台导出 realm，必须保留该 mapper 与两个 client roles，否则站点会一律
按“无角色”拒绝。`roles` client scope 自带的 `resource_access.<client>.roles`
仅作兼容兜底，不作为主契约。

broker 侧如需把票证直接带回 Keycloak，可配置 `KEYCLOAK_LOGIN_URL`；模板必须
包含 `{sasu_ticket}` 占位符。该配置不属于 realm JSON，也不得写入真实域名或
secret。
