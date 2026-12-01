-- 0006_schema_hardening.sql —— 租户范围唯一键 + 预留表标注
--
-- 两件事，都属于"schema 与文档/实现对齐"，不改任何业务行为：
--
-- 1. 唯一键纳入 tenant_id。
--    0001 里 external_identity 的四位组唯一约束、app_registry 的主键都是全局的，
--    单租户（单校区）没问题，但多租户时租户 B 无法绑定与租户 A 相同的外部标识，
--    也无法登记同名应用。租户隔离必须在唯一键上就成立，而不是只靠 RLS。
--
-- 2. 给三张"只有 schema、没有写入路径"的表加注释。
--    session / logout_target / app_registry 目前在 src/ 与 scripts/ 中没有任何
--    insert/update，但文档口径（sid 只读镜像、逐应用残留秒数）容易被读成"已实现"。
--    注释进数据库，运维和后来者一眼能看到真实状态。

-- ---------------------------------------------------------------- 1. 唯一键

-- external_identity：四位组唯一 → 租户内四位组唯一。
-- 约束名保持不变，避免调用方/测试按名匹配时失效。
alter table external_identity
  drop constraint external_identity_four_tuple_uq;

alter table external_identity
  add constraint external_identity_four_tuple_uq
  unique (tenant_id, source_system, id_type, external_scope, external_id_norm);

-- app_registry：app_id 单列主键 → (tenant_id, app_id) 复合主键。
-- 先摘掉 logout_target 的外键，否则主键无法重建。
alter table logout_target
  drop constraint logout_target_app_id_fkey;

alter table app_registry
  drop constraint app_registry_pkey;

alter table app_registry
  add constraint app_registry_pkey primary key (tenant_id, app_id);

-- 复合外键同时约束了"登出目标与应用必须属于同一租户"，
-- 这是 0002 里没有表达的一致性。
alter table logout_target
  add constraint logout_target_app_fkey
  foreign key (tenant_id, app_id) references app_registry (tenant_id, app_id);

-- ------------------------------------------------------------ 2. 预留表标注

comment on table session is
  'Keycloak sid 的只读镜像（预留，当前无写入路径）：不是会话权威，不得用于授权判断；'
  '写入需要 Keycloak EventListenerProvider，尚未实现';

comment on table logout_target is
  '逐应用登出残留（预留，当前无写入路径）：logout_job 只记录作业本身，'
  '逐应用 T_res 依赖 Phase 2 的登出编排器';

comment on table app_registry is
  '应用登记（预留，当前无写入路径）：allowed_personas / logout_tier / max_residual_seconds '
  '的 schema 已就绪，等待管理端接入';
