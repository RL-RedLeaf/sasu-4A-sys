# SASU Keycloak Realm

> 上级文档：[README](../../README.md) ｜ 相关模块：[keycloak-spi](../../keycloak-spi/README.md) ｜ 版本：v0.1 ｜ 日期：2026-11-20
> 实测版本：Keycloak 26.0.7 + JDK 17（Minecraft runtime）+ 独立 H2 临时库

`sasu-realm.json` 是从真实联调实例导出的 realm 配置，已做以下清洗：

- 没有真实用户；只保留 `service-account-sasu-broker-admin`，其 `realm-management` 角色为 `manage-users`、`view-users`；
- broker URL、内部 token、Admin client secret 全部改为 `${SASU_*}` 占位符；
- `sasu-portal` 只保留生产示例回调和本地开发回调 `http://127.0.0.1:5173/*`；
- 不包含客户端私钥、SMTP 密码或真实通讯录数据。

## 导入

先在当前进程设置三项环境变量，再执行：

```powershell
$env:SASU_BROKER_URL = "http://sasu-broker:8080"
$env:SASU_INTERNAL_API_TOKEN = "<至少 32 位随机串>"
$env:SASU_BROKER_ADMIN_CLIENT_SECRET = "<Keycloak service account secret>"

$env:JAVA_HOME = "C:\Users\guyuh\AppData\Roaming\.minecraft\runtime\java-runtime-gamma-snapshot"
& "<KEYCLOAK_HOME>\bin\kc.bat" import --file keycloak/realm/sasu-realm.json --optimized
```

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

`sasu-broker-admin` 的 secret 只从部署环境注入，不得回填到本文件或 Git。

broker 侧如需把票证直接带回 Keycloak，可配置 `KEYCLOAK_LOGIN_URL`；模板必须
包含 `{sasu_ticket}` 占位符。该配置不属于 realm JSON，也不得写入真实域名或
secret。
