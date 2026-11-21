# SASU Keycloak SPI

本模块只做 Keycloak 26.x 的扩展，不 fork Keycloak：

- `SasuUserStorageProvider`：把 `sasu-broker` 的人员目录接入 Keycloak；
- `SasuUserStorageProvider` 同时实现 `UserQueryProvider`，只允许 Admin API 按 `person_id` exact 查询，避免外部目录被枚举；
- `SasuLoginAuthenticator`：手机号 + 密码，或手机号 + 一次性认领码 + 新密码；
- `SasuTicketAuthenticator`：读取 `sasu_ticket` 查询参数，经 broker 内部接口兑换一次性登录票证，再继续 persona 选择；
- `SasuPersonaAuthenticator`：登录后让用户选择 persona，家长再选择当前孩子；
- `SasuClaimsMapper`：把 `sub` 固定为 `person_id`，并写入 `tenant_id`、`persona_id`、`active_persona`、`current_student_id`、`auth_epoch`。
- `SasuRealmResourceProvider`：提供 `POST /realms/{realm}/sasu/switch-persona`，只修改当前 Keycloak 会话 notes，不自签 token。

broker 只做目录和策略判定，不签发 JWT；浏览器最终拿到的是 Keycloak 的 RS256 token。

## 构建

```powershell
$env:JAVA_HOME = "C:\Users\guyuh\AppData\Roaming\.minecraft\runtime\java-runtime-gamma-snapshot"
$env:GRADLE_USER_HOME = "$env:TEMP\sasu-gradle-home"
& "D:\gradle-8.11.1\bin\gradle.bat" -p keycloak-spi jar --no-daemon
```

把 `keycloak-spi/build/libs/sasu-keycloak-spi-0.1.0.jar` 放到 Keycloak 的 `providers/`，
然后执行 `kc.sh build`。不要使用 `gradlew`。

## 配置

User Storage Provider、`sasu-ticket`、`sasu-login` 和 `sasu-persona-selector` 都需要：

- `brokerUrl`：例如 `http://sasu-broker:8080`（生产使用集群内网或 mTLS）
- `internalToken`：与 broker 的 `INTERNAL_API_TOKEN` 相同

认证流中把 `sasu-ticket`、`sasu-login` 和 `sasu-persona-selector` 串在同一个
forms 子流，顺序必须是 ticket → 登录 → persona。`sasu-ticket` 在无
`sasu_ticket` 参数时直接放行到密码登录；有票证但兑换失败时返回登录页错误，
不会抛 500。客户端 scope 中启用 `sasu-claims`（含 `sasu-claims` mapper 与
`sasu-portal-audience` mapper）。
`sasu-claims` 必须让 access token 的 `aud` 包含 `sasu-portal`。

broker 侧可选配置 `KEYCLOAK_LOGIN_URL`，例如：

```text
https://sso.example.edu.cn/realms/sasu/protocol/openid-connect/auth?client_id=sasu-portal&sasu_ticket={sasu_ticket}
```

模板必须包含 `{sasu_ticket}`。缺失模板时 broker 只返回一次性 ticket，不返回
`redirectTo`；ticket 有效期不超过 60 秒，仅存 SHA-256 哈希，兑换接口为
`POST /internal/keycloak/login-tickets/redeem`。

`SasuClaimsMapper` 必须排在 Keycloak 内置 `Subject (sub)` mapper 之后
（本实现声明了更高的 priority）。这是为了让 `sub` 指向 `person_id`，而不是
Keycloak 的 federated storage id。上线前必须在 AC-01 中验证：

- 教师/家长切换 persona 后 `sub` 不变；
- `sub` 等于 `person_id` 且不是 `f:<component>:...`；
- `current_student_id` 只出现在 guardian 会话；
- 登出/踢人走 Keycloak Admin API，broker 不生成 token。

## 身份切换

```http
POST /realms/sasu/sasu/switch-persona
Authorization: Bearer <access_token>
Content-Type: application/json

{"personaId":"<persona_id>","studentId":"<student_id 或空>"}
```

成功时更新 Keycloak `UserSessionModel` 的 notes，并返回
`residualSeconds` 与 `next=refresh_token`。客户端必须用 refresh token 换新
access token；旧 access token 在 TTL 结束前仍然可验签，这是无状态 JWT 的预期
边界，不允许在 broker 里伪造“秒撤”。

非本人 persona 返回 403；非 guardian 携带 `studentId` 返回 400；错误响应也要
带 CORS 头，否则浏览器前端只能看到不透明的网络错误。

## Admin API 与 federated user id

Keycloak 的外部存储用户 id 形如 `f:<component>:<person_id>`，冒号是 id 的一部分。
- 动作 B（按 `sid` 踢单个会话）用 Keycloak 的 `/admin/realms/{realm}/sessions/{sid}`，不依赖 user id；
- 动作 A（踢该人全部会话）先用 exact `username=person_id` 查 Keycloak user id，再调用 `/users/{id}/logout`；
- 不能把 `f:...` 的冒号编码成 `%3A`，否则 Keycloak 26.0.7 会返回 404；
- Admin client 只申请 `manage-users` / `view-users`，不授予 realm-admin。

### 联邦用户角色映射只读（2026-11-21 实测）

`SasuUserAdapter` 继承 `AbstractUserAdapter`，其 `grantRole` / `deleteRoleMapping`
默认抛 `ReadOnlyException`。用 Admin API 给联邦用户分配 `sasu-task-system` 的
`task-system-teacher` 时，Keycloak 返回 `unknown_error`，服务端日志为
`SasuUserAdapter$ReadOnlyStorageException: SASU federated user storage is read-only`。

因此当前部署下 **client roles 无法分配给联邦用户**。
2026-11-21 处理结论：**不改 SPI**（`SasuUserAdapter` 保持只读），站点授权已从
Keycloak client roles 改为站点本地 `sso_access` 名单，`task-system-teacher` /
`task-system-admin` 与对应 mapper 已从 realm 删除；本条只作为历史边界记录保留。
不得在站点改按用户名/手机号匹配。

## Realm 导入

`keycloak/realm/sasu-realm.json` 是清洗后的 26.0.7 导出，包含 `sasu-browser`、
`sasu-claims` scope、`sasu-broker-admin` service account 和上述三个 authenticator。
导入前设置：

```powershell
$env:SASU_BROKER_URL='http://sasu-broker:8080'
$env:SASU_INTERNAL_API_TOKEN='<32+ random chars>'
$env:SASU_BROKER_ADMIN_CLIENT_SECRET='<client secret>'
& '<KEYCLOAK_HOME>\bin\kc.bat' import --file keycloak/realm/sasu-realm.json --optimized
```

`VERIFY_PROFILE` 必须保持 disabled：federated user 的姓名/邮箱为空，否则 Keycloak
会把登录导向资料补全页。生产环境的 `sasu-portal` 回调地址要替换掉仓库内的
`http://127.0.0.1:5173/*` 开发地址。

## 微信

微信不是新的 IdP。后续 `sasu-broker` 增加 `wechat` connector，把微信
`openid/unionid` 归一到同一个 `person_id`；Keycloak 仍然只负责认证流和签发。
本期 `WECHAT_ENABLED=false`，本模块不注册微信登录入口。
