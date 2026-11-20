# 身份源 connector 约定

`src/broker` 分成两层：**connector（来源相关）** 与 **核心（来源无关）**。

- 每个来源一个目录：`connectors/dingtalk/`（首个实现）、`connectors/wechat/`（延后）。
- connector 只负责：取凭据/换 token、渠道流程（扫码/免登/回调）、把来源标识解析成 `person_id`、把来源事件转成标准内部事件。
- 核心层（`src/service/`、`src/domain/`、`src/http/`）只认：
  - `person_id` / `persona` / `current_student_id`
  - `external_identity(source_system, id_type, external_scope, external_id_norm)`
- **禁止**：
  - 在核心层判断 `corpId` / `unionId` / `openid` 等单一来源字段；
  - 在 connector 里直接写 `person` / `persona` 表（走 `src/service/identityDirectory.ts`）；
  - 签发 JWT 或维护 session —— Keycloak 是唯一会话权威；
  - 按手机号自动合并两个已有账号。
- 钉钉与微信**同层**。钉钉先做是排期（教师侧主路径），不是架构特权；微信只有认证能力，不提供通讯录/事件。
