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

当前钉钉 connector 已实现：

- 扫码握手 `/auth/dingtalk/scan` + `/callback/dingtalk/scan`（state 一次性、5 分钟；authCode 单次使用）；
- 工作台免登 `/auth/dingtalk/freeLogin`（服务端配置 corpId，不信任前端参数）；
- 扫码/免登解析成功后签发 60 秒一次性登录票证（`loginTicket`，可附 `redirectTo`）；
- 事件处理 `/callback/dingtalk/stream`（按 EventId 幂等；离职/删除仅置 disabled，不物理删除）；
  **必须带 `X-Sasu-Internal-Token`**（与 broker 内部接口同一凭证）：只校验 `corpId` 不够，
  该值在校内半公开，伪造一条 `user_leave_org` 即可禁用账号；未配置凭证时端点返回 503（fail closed），
  不默认开放；
- 应用 token 按 clientId 分桶缓存，到期前 5 分钟刷新；
- `unionId` → `userId` → `person_id` 的解析只发生在 `dingtalk/identityResolver.ts`，核心目录只接收 `external_identity` 四位组。

边界说明：这些接口完成“钉钉身份已解析到 person_id + 一次性票证”，返回
`loginTicket` 和 `next=keycloak-authentication`；它们不创建会话、不签发 JWT，
最终登录闭环仍必须进入 Keycloak。当前为 mock 覆盖，**钉钉真实运行时未联调**；
WebSocket Stream 客户端也未引入，`/callback/dingtalk/stream` 只提供事件处理边界与幂等测试。
