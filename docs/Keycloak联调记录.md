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

`aud` 最初只有 `account`，通过 `sasu-claims` scope 的 audience mapper 加入
`sasu-portal` 后，access token 的 `aud` 同时包含 `sasu-portal` 与 `account`。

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
- 票证的浏览器端到端登录：**未做脚本化请求**；本轮只完成 broker mock、SPI 编译和 realm 导入；
- 微信扫码/微信内免密：本期 `WECHAT_ENABLED=false`，只保留 broker `wechat` 接入点和数据模型；
- CAS 门面：未启动；
- PostgreSQL 生产库、Redis、mTLS/零信任网关：未在本机验证；
- L4 零信任踢人：留到 Phase 2；当前只有 L1 + L5，残留按 access TTL 记录。

## 5. 配置边界

`keycloak/realm/sasu-realm.json` 中的所有真实值已替换为环境变量占位符：
`SASU_BROKER_URL`、`SASU_INTERNAL_API_TOKEN`、`SASU_BROKER_ADMIN_CLIENT_SECRET`。
导入前按 `keycloak/realm/README.md` 设置；secret 不得提交。
