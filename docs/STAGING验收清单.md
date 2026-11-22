# Staging 验收清单

> 上级文档：[Phase1出口清单 §4](Phase1出口清单.md) ｜ 关联：[环境与资源申请清单](phase0/06-环境与资源申请清单.md)、[Keycloak联调记录 §2.6](Keycloak联调记录.md)、站点仓 `deploy/SSO-KEYCLOAK.md`（§4/§6）、站点仓 `deploy/nginx.conf`、站点仓 `deploy/RUNBOOK.md`、[05 统一接入规范 §3](phase0/05-统一接入规范（草案）.md)、[04 验收用例 AC-04](phase0/04-验收用例与实测记录表.md)
> 版本：v0.1 ｜ 日期：2026-11-22
> 状态：**待执行**。2026-11-22 时 staging 前置条件（主机/域名/TLS 证书/nginx/非 root MySQL 账号）一项都未落实（06 申请清单仍在学校侧），本文档是**待执行清单**，不是验收记录。执行结果另写入 `docs/STAGING验收记录.md`。

---

## 1. 前置条件（缺一即停，不得用替代品凑）

对应 [06 环境与资源申请清单](phase0/06-环境与资源申请清单.md) §1/§2 的申请项。执行前逐项确认，**任何一项缺失就停下向学校/运维要资源，不要在开发机上安装 nginx/证书/Docker/新数据库来替代**，也不要把"本机 HTTP + localhost"写成 staging 通过。

| # | 前置条件 | 要求 | 来源 | 状态 |
|---|---|---|---|---|
| P1 | staging 主机 | Linux，可跑 Node 24、MySQL 8、Keycloak 26.0.7（JDK 17/21）；具备 root/sudo，可开放 80/443 | 06 §1.1 | 待填 |
| P2 | 站点域名 | 一个可公网/校园网解析的域名，如 `app.test.<学校域名>`；Keycloak 另需 `sso.test.<学校域名>` | 06 §2.2 | 待填 |
| P3 | TLS 证书 | 泛域名证书或每域名一张有效证书（Let's Encrypt 可自助签发也算"有效"） | 06 §2.4 | 待填 |
| P4 | 反向代理 | nginx 已装且可改配置、可 reload（学校已在用的反代亦可，格式要求见 §3.4） | 06 §1.1 | 待填 |
| P5 | MySQL 非 root 账号 | 学校提供，或授权在 staging MySQL 上自行创建（命令见 §3.1） | 06 §1 | 待填 |

## 2. 占位符约定

下文所有命令中的占位符在执行时**全文替换**，替换结果记入 `STAGING验收记录.md` §1（域名可明文，密码/secret 只写变量名）。

| 占位符 | 含义 | 示例 |
|---|---|---|
| `<staging>` | 站点（应用）公开 origin，不带尾部 `/` | `app.test.school.edu.cn` |
| `sso.<staging>` | Keycloak 公开 origin | `sso.test.school.edu.cn` |
| `<KC_DB_PASSWORD>` / `<MYSQL_PASSWORD>` / `<MIG_PASSWORD>` | 三个数据库账号密码（hex 生成，避免连接串特殊字符） | `openssl rand -hex 24` |
| `<SECRET_*>` | Keycloak client secret 渲染值 | `openssl rand -hex 24` |

## 3. 任务 A：staging 部署

### 3.1 MySQL 独立库 + 非 root 账号（P5）

```sql
-- 以管理员身份执行（学校提供的管理账号，或一次性 root）
CREATE DATABASE kc_staging   CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE DATABASE sasu_staging CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE USER 'sasu_kc'  @'%' IDENTIFIED BY '<KC_DB_PASSWORD>';   -- Keycloak：需要 DDL（建表/升级）
CREATE USER 'sasu_app' @'%' IDENTIFIED BY '<MYSQL_PASSWORD>';   -- 站点运行：最小 DML
CREATE USER 'sasu_mig' @'%' IDENTIFIED BY '<MIG_PASSWORD>';     -- 仅迁移时用：需要 DDL

GRANT ALL PRIVILEGES ON kc_staging.*   TO 'sasu_kc' @'%';
GRANT SELECT,INSERT,UPDATE,DELETE ON sasu_staging.* TO 'sasu_app'@'%';
GRANT ALL PRIVILEGES ON sasu_staging.* TO 'sasu_mig'@'%';
FLUSH PRIVILEGES;
```

验证**运行账号没有越权**（两条都要执行并留输出）：

```bash
mysql -u sasu_app -p'<MYSQL_PASSWORD>' -e 'USE sasu_staging; SELECT 1;'        # 期望：1
mysql -u sasu_app -p'<MYSQL_PASSWORD>' -e 'SELECT User FROM mysql.user;'       # 期望：拒绝（ERROR 1142）
```

部署完成前不做全量备份，部署完成后做一次并把**备份文件路径 + SHA256 + 恢复命令**记入验收记录：

```bash
mysqldump --single-transaction --triggers --routines --hex-blob \
  -u <管理账号> -p --databases kc_staging sasu_staging > /var/backups/mysql/staging-$(date +%F-%H%M).sql
sha256sum /var/backups/mysql/staging-*.sql

# 恢复命令（演练到临时库一次，确认可恢复后删除临时库）
mysql -u <管理账号> -p -e 'CREATE DATABASE restore_probe'
mysql -u <管理账号> -p restore_probe < /var/backups/mysql/staging-<时间戳>.sql
```

### 3.2 Keycloak 26.0.7 生产模式（`start --optimized`）

前置：主机已有 Keycloak 26.0.7 发行包（`/opt/keycloak-26.0.7`）+ JDK 17/21。`KC_DB` 是 build-time 选项，**不能**出现在 start 命令里；连接参数走 run-time 环境变量（实测记录见 Keycloak联调记录）。

```bash
# 1) build（一次性）
cd /opt/keycloak-26.0.7
JAVA_HOME=<JDK17 路径> bin/kc.sh build --db mysql

# 2) 渲染 realm 占位符（Keycloak 不展开 ${SASU_*}，且 prod 模式对未渲染占位符的
#    client URL 校验从严，会启动失败）。占位符全集共 10 个，漏一个都炸：
sed -e 's|\${SASU_TASK_SYSTEM_ORIGIN}|https://<staging>|g' \
    -e 's|\${PILOT_ORIGIN}|https://demo.<staging>|g' \
    -e 's|\${JBG_PILOT_ORIGIN}|https://jbg.<staging>|g' \
    -e 's|\${SASU_BROKER_URL}|https://broker.<staging>|g' \
    -e 's|\${SASU_INTERNAL_API_TOKEN}|<SECRET_INTERNAL>|g' \
    -e 's|\${SASU_BROKER_ADMIN_CLIENT_SECRET}|<SECRET_BROKER_ADMIN>|g' \
    -e 's|\${SASU_TASK_SYSTEM_CLIENT_SECRET}|<SECRET_TASK_SYSTEM>|g' \
    -e 's|\${SASU_SITE_ADMIN_CLIENT_SECRET}|<SECRET_SITE_ADMIN>|g' \
    -e 's|\${SASU_PILOT_DEMO_CLIENT_SECRET}|<SECRET_PILOT_DEMO>|g' \
    -e 's|\${SASU_JBG_PILOT_CLIENT_SECRET}|<SECRET_JBG>|g' \
    sasu-realm.json > /opt/keycloak-26.0.7/data/import/sasu-realm-staging.json
chmod 600 /opt/keycloak-26.0.7/data/import/sasu-realm-staging.json
# demo/jbg/broker 本轮不部署 staging 也必须渲染（client URL 只是登记值，不需要可达）

# 3) 导入
bin/kc.sh import --file /opt/keycloak-26.0.7/data/import/sasu-realm-staging.json --optimized

# 4) 启动（TLS 由 nginx 终结；hostname 与 issuer 严格一致，不用 hostname-strict=false 掩盖）
export KC_DB_URL='jdbc:mysql://127.0.0.1:3306/kc_staging?useSSL=false&allowPublicKeyRetrieval=true&characterEncoding=utf8mb4'
export KC_DB_USERNAME=sasu_kc
export KC_DB_PASSWORD='<KC_DB_PASSWORD>'
export KC_HOSTNAME='https://sso.<staging>'      # hostname v2：完整 URL 形式合法（host:port 不行）
export KC_PROXY_HEADERS=xforwarded              # 信任 nginx 的 X-Forwarded-*
JAVA_HOME=<JDK17 路径> bin/kc.sh start --optimized \
  --log=file --log-file=/opt/keycloak-26.0.7/data/log/keycloak.log
```

**issuer 探针**（期望逐字符等于 `https://sso.<staging>/realms/sasu`）：

```bash
curl -fsS 'https://sso.<staging>/realms/sasu/.well-known/openid-configuration' \
  | grep -o '"issuer":"[^"]*"'
```

Keycloak 自身日志：HTTP access log 保持默认**关闭**（`KC_HTTP_ACCESS_LOG_ENABLED` 不设）；若学校环境强制开启，必须去掉原始请求行（`%r`）与 query（`%q`），见 §4.2 同一 grep 口径。

### 3.3 站点部署（NODE_ENV=production）

形态二选一，执行时确认后把选型记入验收记录：

- **形态 A（推荐，与 RUNBOOK §4.2/§5 一致）**：`deploy/docker-compose.yml` 容器部署（web 容器内 nginx 已是 `sasu_safe` 格式并分流 `/api/`），宿主 nginx 只做 TLS 终结反代 web 容器。
- **形态 B**：API 裸进程（Node 24）+ web 静态产物由宿主 nginx 托管，结构同 `deploy/nginx.conf`（`/api/` → `127.0.0.1:3000`，`/` → 静态 + SPA 回退）。

`.env`（两形态共用变量，secret 只写变量名；`PUBLIC_ORIGIN=https://…` 时会话 Cookie 自动 `Secure`）：

```dotenv
NODE_ENV=production
PORT=3000
DATABASE_URL=mysql://sasu_app:<MYSQL_PASSWORD>@mysql:3306/sasu_staging
JWT_SECRET=<openssl rand -base64 48>
SASU_SSO_ID_TOKEN_KEY=<openssl rand -base64 48，必须独立于 JWT_SECRET>
SESSION_DAYS=7
UPLOAD_DIR=/data/uploads
PUBLIC_ORIGIN=https://<staging>
TZ=Asia/Shanghai
LOG_LEVEL=info

SASU_SSO_ENABLED=true
SASU_SSO_ISSUER=https://sso.<staging>/realms/sasu
SASU_SSO_CLIENT_ID=sasu-task-system
SASU_SSO_CLIENT_SECRET=<SECRET_TASK_SYSTEM，与 realm 渲染值一致>
SASU_SSO_REDIRECT_URI=https://<staging>/api/v1/auth/sso/callback
SASU_SSO_POST_LOGOUT_REDIRECT_URI=https://<staging>/login
SASU_SSO_ADMIN_BASE_URL=https://sso.<staging>
SASU_SSO_ADMIN_CLIENT_ID=sasu-task-system-admin
SASU_SSO_ADMIN_CLIENT_SECRET=<SECRET_SITE_ADMIN，与 realm 渲染值一致>
SASU_SSO_ADMIN_LOCAL_FALLBACK=false    # 仅 C3 演练时临时改 true，结束立即改回
```

迁移**单独用 owner 账号执行**（运行账号 `sasu_app` 只有 DML，启动期自动迁移会失败）：

```bash
DATABASE_URL='mysql://sasu_mig:<MIG_PASSWORD>@127.0.0.1:3306/sasu_staging' pnpm db:migrate
```

**issuer/redirect 一致性探针**（期望 Location 的 issuer 与 `redirect_uri` 与上表逐字符一致）：

```bash
curl -fsS -D - -o /dev/null 'https://<staging>/api/v1/auth/sso/start' | grep -i '^location:'
# 期望：https://sso.<staging>/realms/sasu/protocol/openid-connect/auth?...
#       &redirect_uri=https%3A%2F%2F<staging>%2Fapi%2Fv1%2Fauth%2Fsso%2Fcallback
curl -fsS 'https://<staging>/healthz'    # 期望 {"ok":true,"db":true,...}
```

### 3.4 nginx（TLS 终结 + `sasu_safe` 日志）

日志格式必须与站点仓 `deploy/nginx.conf` 一致（不记录 `$request_uri`/`$args`/Referer）：

```nginx
# /etc/nginx/conf.d/sasu-staging.conf
log_format sasu_safe '$remote_addr - $remote_user [$time_local] "$host" '
                     '"$request_method $uri $server_protocol" $status $body_bytes_sent '
                     '"$http_user_agent"';

# 80 → 443（重定向块关日志，避免早期明文请求落盘）
server {
    listen 80 default_server;
    server_name _;
    access_log off;
    return 301 https://$host$request_uri;
}

# 站点 + API（形态 A：反代 web 容器；形态 B 把 / 换成静态 root + /api/ → 3000）
server {
    listen 443 ssl http2;
    server_name <staging>;
    ssl_certificate     /etc/nginx/tls/<staging>.fullchain.pem;
    ssl_certificate_key /etc/nginx/tls/<staging>.key;
    access_log /var/log/nginx/app.access.log sasu_safe;
    client_max_body_size 25m;
    add_header X-Content-Type-Options nosniff always;

    location / {
        proxy_pass http://127.0.0.1:8080;      # 形态 B：见 deploy/nginx.conf 结构
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
        proxy_read_timeout 30s;
    }
}

# Keycloak
server {
    listen 443 ssl http2;
    server_name sso.<staging>;
    ssl_certificate     /etc/nginx/tls/sso.fullchain.pem;
    ssl_certificate_key /etc/nginx/tls/sso.key;
    access_log /var/log/nginx/sso.access.log sasu_safe;

    location / {
        proxy_pass http://127.0.0.1:8080;      # Keycloak 内部 HTTP 端口
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
    }
}
```

```bash
nginx -t && systemctl reload nginx    # 或 docker restart <web 容器>（形态 A 内层配置不动，已合规）
```

### 3.5 部署探针汇总

| 探针 | 期望 | 记入验收记录 |
|---|---|---|
| `curl -fsS https://sso.<staging>/realms/sasu/.well-known/openid-configuration \| grep -o '"issuer":"[^"]*"'` | 精确等于 `https://sso.<staging>/realms/sasu` | 命令输出 |
| `curl -fsS -D - -o /dev/null https://<staging>/api/v1/auth/sso/start \| grep -i location` | issuer/redirect_uri 全 HTTPS 公网地址 | 命令输出 |
| `curl -fsS https://<staging>/healthz` | `{"ok":true,"db":true,...}` | 命令输出 |
| `mysql -u sasu_app -p… -e 'SELECT User FROM mysql.user'` | 拒绝 | 命令输出 |
| `mysqldump` 备份 + 恢复演练 | 成功恢复到临时库 | 文件路径 + SHA256 + 恢复命令 |

## 4. 任务 B：日志脱敏与 Cookie（本轮核心）

### 4.1 先造日志（触发流程，顺序执行）

1. 教师浏览器 SSO 登录 → 进入站点（产生 `code=`、`sasu_ticket` 类查询参数的真实流量）；
2. 站点登出（L1：`POST /api/v1/auth/logout` → 浏览器跳 end_session URL，**该 URL 带 `id_token_hint`**）；
3. 管理员登录 → `POST /api/v1/admin/users/:id/revoke-sessions`（动作 B 编排器）→ 等待 BC 回执；
4. 教师再登录一次。

### 4.2 三类日志 × 三关键词 grep（命中数必须全 0）

| 日志 | 默认路径 | 说明 |
|---|---|---|
| 站点反代 access log | `/var/log/nginx/app.access.log` | `sasu_safe` 格式 |
| Keycloak 前置反代 log | `/var/log/nginx/sso.access.log` | `sasu_safe` 格式 |
| Keycloak 自身日志 | `/opt/keycloak-26.0.7/data/log/keycloak.log` | HTTP access log 默认关闭；若学校环境开启需去 query 后重测 |

```bash
for f in /var/log/nginx/app.access.log /var/log/nginx/sso.access.log \
         /opt/keycloak-26.0.7/data/log/keycloak.log; do
  echo "== $f"
  echo "sasu_ticket   : $(grep -c 'sasu_ticket'   "$f" || true)"
  echo "id_token_hint : $(grep -c 'id_token_hint' "$f" || true)"
  echo "code=         : $(grep -c 'code='         "$f" || true)"
done
```

判定：**每行数字必须为 0**。`code=` 若命中，先复核是否真是授权码：

```bash
grep -oE 'code=[^&" ]{1,80}' <命中的日志> | sort -u
```

**若发现泄漏**：不许只改文档。修改 nginx/Keycloak 日志配置 → reload → 重复 §4.1 全流程 → 重新 grep；修复前后的命中数都记入验收记录「泄漏处置」表。

### 4.3 Cookie 属性检查

取证方法（每个场景都要）：浏览器 DevTools → Network → 对应请求的响应头 `Set-Cookie` 截图，或 Application → Cookies 面板截图（面板直接显示 HttpOnly/Secure/SameSite 列）。

| Cookie | 场景 | 期望属性 | staging 开关 |
|---|---|---|---|
| `sasu_token` | 教师/管理员 SSO（回调 302 下发） | `HttpOnly; Secure; SameSite=Lax; Max-Age=1800` | `PUBLIC_ORIGIN=https://…` 自动 Secure |
| `sasu_token` | 管理员 break-glass 本地登录 | 同上，**固定 1800 秒**（不用 SESSION_DAYS） | `SASU_SSO_ADMIN_LOCAL_FALLBACK=true` 时演练 |
| `sasu_token` | 学生本地登录（`stu_pilot`） | `HttpOnly; Secure; SameSite=Lax; Max-Age=SESSION_DAYS×86400` | `SESSION_DAYS` |
| `pilot_demo_session` | demo SSO（仅当 demo 已上 staging） | `HttpOnly; Secure; SameSite=Lax; Max-Age=1800` | `PILOT_COOKIE_SECURE=1`（默认 false，必须显式开） |
| `jbg_session` | jbg SSO（仅当 jbg 已上 staging） | `HttpOnly; Secure; SameSite=Lax; Max-Age=1800` | `JBG_COOKIE_SECURE=1`（默认 false，必须显式开） |

## 5. 任务 C：真实浏览器矩阵（staging）

执行规则：全部用真实浏览器（Playwright/DevTools），**不拿脚本 Cookie 罐替代**；每个场景独立隔离上下文（等价 Cookie 罐隔离，避免 Keycloak 复用会话串场）；截图 + 网络请求日志留证，脚本结果只作补充。

| 编号 | 场景 | 期望 | 证据 |
|---|---|---|---|
| C1a | 教师**无 access** 访问站点 | 友好 403（非 500/裸堆栈） | 截图 |
| C1b | 管理员加 access（`PUT /api/v1/admin/sso-access`，`reason` 必填）→ 教师 SSO → JIT → 进入 | 登录成功、JIT 建号、进入站点 | 截图 + 响应 |
| C1c | 教师重复登录 | **不重建会话**：`sso_sessions` 行数不增、原 sid 保持 | SQL 查询输出 |
| C2 | 学生本地登录成功；教师账号本地密码登录被拒 | 学生进入；教师被拒（SSO 通道对学生不开放不变） | 截图 |
| C3 | break-glass：`SASU_SSO_ADMIN_LOCAL_FALLBACK=false` → 拒绝；临时改 `true` 重启 → 成功且会话 1800 秒 | 两态截图；**演练结束立即改回 false 并重启** | 截图 + 配置变更记录（脱敏） |
| C4 | 站点踢人：同一教师 4 个隔离上下文各建 1 个 SSO 会话 → 管理员 `POST /api/v1/admin/users/:id/revoke-sessions` | `revoked=4、failed=0、partial=false、tResSeconds≤5`；4 个上下文下一次请求均 401；BC 回执 4/4（`sso_logout_jtis` 计数 +4） | JSON 响应 + 401 截图 + SQL |
| C5 | L1：站点登出 + Keycloak end_session 跳转回 `https://<staging>/login`；L3：BC 到达后下一次请求 401 | 两段均达成（L3 可由 C4 的 BC 路径覆盖，需单独再验一次 end_session 触发） | 截图 |
| C6 | demo / jbg（**可选**，仅当已部署到 staging）：各做一次登录+登出 | 记录 T_res | 截图 + 计时 |

T_res 口径沿用既有测量法（见站点 `deploy/SSO-KEYCLOAK.md` §4 与 4A 联调记录 §2.6）：踢人响应 `tResSeconds` 为准，浏览器轮询 `/auth/me` 遇 401 的时间差作旁证。

## 6. 证据与记录格式（任务 D）

### 6.1 `docs/STAGING验收记录.md` 骨架（执行完成后新建）

1. 环境：域名、证书类型/有效期、Keycloak 26.0.7、Node/MySQL 版本、部署形态（A/B）、账号列表（**全部脱敏**，只写变量名与账号名，不写密码/secret）；
2. 部署命令：§3 实际执行的命令（含与清单的差异）；
3. 日志 grep 结果：§4.2 输出原样粘贴（三类日志 × 三关键词 × 命中数 0）+ 泄漏处置表（如有）；
4. Cookie 属性：§4.3 表逐行打勾 + 截图路径；
5. 浏览器矩阵：§5 表逐行结果 + T_res；
6. 未通过项与剩余缺口。

### 6.2 出口清单回填口径

- [Phase1出口清单](Phase1出口清单.md) §4 五个未实测项（HTTPS/TLS/Secure Cookie、代理日志脱敏、非 root MySQL、Keycloak 生产模式、~~真实钉钉~~——钉钉项本轮范围外保持不动）逐条 `[ ]` → `[x]` + 证据路径；未做的保持 `[ ]`；
- §1 结论快照同步：staging 缺口关闭后，**Phase 1 状态仍为"未通过（有条件）"**——剩余缺口还有第 2 项（jbg 生产改造：接 datahub/替换旧 30013 入口）与第 3 项（多应用全局踢人编排器，Phase 2），全部满足才可改"通过"。

### 6.3 deploy 文档同步点（不含 secret）

- 站点仓 `deploy/SSO-KEYCLOAK.md` §6/§7：补 staging 实际域名、代理层级（宿主 nginx → web 容器）与实测 grep 结论；
- 站点仓 `deploy/RUNBOOK.md`：补 staging 与试用（IP:8080）形态差异；
- 本清单状态行改为"已执行（2026-XX-XX）"，指向验收记录。

## 7. 执行顺序与停止条件

1. §1 前置条件逐项确认 → **任何一项"待填"未落实即停**，按 06 清单向学校/运维催办；
2. §3.1 MySQL → §3.2 Keycloak → §3.3 站点 → §3.4 nginx → §3.5 探针；
3. §4.1 造日志 → §4.2 grep（0 命中）→ §4.3 Cookie；
4. §5 浏览器矩阵 C1–C6；
5. §6 记录 + 回填。

## 8. 明确不做（本轮边界）

- **jbg 生产改造**（接 datahub、替换旧 30013 入口）——出口缺口第 2 项，本轮不动；
- **多应用全局踢人编排器**——出口缺口第 3 项，Phase 2；站点自身 L3/动作 B 已闭环；
- 不在开发机安装 nginx/证书/Docker/新数据库来"替代"staging；
- 不把真实通讯录/课表/成绩导入 staging，测试账号全虚构；
- 不提交任何真实 secret/证书/备份/人员数据进 git；
- demo/jbg 未部署到 staging 则 C6 整项标"未执行"，不得用本机结果顶替。
