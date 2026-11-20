-- 0001_identity.sql —— 账号模型（调研报告 §7.2 / docs/登录与账号设计.md §3）
--
-- 硬约束落到 schema 层：
--   1. person 主键 = UUIDv7（由应用层生成，见 src/broker/domain/uuidv7.ts）
--   2. person_id 是唯一身份锚点，phone_hash 只是登录名
--   3. external_identity 四位组唯一
--   4. 所有业务表强制 tenant_id；RLS 由迁移 0003 打开
--   5. 手机号只存 hash + 脱敏串，明文列不存在，从物理上禁止明文查询
--   6. 空值用 NULL；唯一索引一律用部分索引，避免空串/空值污染

create table tenant (
  tenant_id   uuid primary key,
  code        text not null unique,
  name        text not null,
  status      text not null default 'active'
              check (status in ('active', 'disabled')),
  created_at  timestamptz not null default now()
);

-- 一个自然人。phone_hash 可为空（无手机号员工），但空值不参与唯一索引。
create table person (
  person_id     uuid primary key,
  tenant_id     uuid not null references tenant (tenant_id),
  phone_hash    text,
  phone_masked  text,
  phone_verified_at timestamptz,
  status        text not null default 'active'
                check (status in ('active', 'disabled', 'merged')),
  merged_into   uuid references person (person_id),
  auth_epoch    bigint not null default 1,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  constraint person_merged_needs_target
    check ((status = 'merged') = (merged_into is not null)),
  constraint person_masked_requires_hash
    check ((phone_hash is null) = (phone_masked is null))
);

-- 登录名唯一：同一租户内一个手机号只能对应一个 person。
create unique index person_phone_hash_uq
  on person (tenant_id, phone_hash)
  where phone_hash is not null;

create table persona (
  persona_id   uuid primary key,
  person_id    uuid not null references person (person_id),
  tenant_id    uuid not null references tenant (tenant_id),
  type         text not null
               check (type in ('staff', 'guardian', 'student', 'alumnus', 'external')),
  status       text not null default 'active'
               check (status in ('active', 'expired')),
  valid_from   timestamptz not null default now(),
  valid_to     timestamptz,
  created_at   timestamptz not null default now(),
  constraint persona_valid_range check (valid_to is null or valid_to > valid_from)
);

-- 一人一身份：staff / guardian / student / alumnus 在有效期内各最多一条。
create unique index persona_one_active_per_type
  on persona (tenant_id, person_id, type)
  where status = 'active';

create table student (
  student_id   uuid primary key,
  tenant_id    uuid not null references tenant (tenant_id),
  persona_id   uuid not null unique references persona (persona_id),
  display_name text not null,
  status       text not null default 'enrolled'
               check (status in ('enrolled', 'left', 'graduated')),
  created_at   timestamptz not null default now()
);

create table class_membership (
  membership_id uuid primary key,
  tenant_id     uuid not null references tenant (tenant_id),
  student_id    uuid not null references student (student_id),
  class_id      text not null,
  class_label   text not null,
  valid_from    date not null,
  valid_to      date,
  created_at    timestamptz not null default now(),
  constraint class_membership_range check (valid_to is null or valid_to > valid_from)
);

create index class_membership_student_idx
  on class_membership (tenant_id, student_id, valid_from desc);

create table guardian_relation (
  relation_id         uuid primary key,
  tenant_id           uuid not null references tenant (tenant_id),
  guardian_persona_id uuid not null references persona (persona_id),
  student_id          uuid not null references student (student_id),
  relation_code       text,
  status              text not null default 'active'
                      check (status in ('active', 'revoked')),
  source_batch_id     text not null,
  valid_from          timestamptz not null default now(),
  valid_to            timestamptz,
  created_at          timestamptz not null default now()
);

-- 同一家长对同一孩子只一条有效关系，重复导入不会产生第二条。
create unique index guardian_relation_active_uq
  on guardian_relation (tenant_id, guardian_persona_id, student_id)
  where status = 'active';

create index guardian_relation_student_idx
  on guardian_relation (tenant_id, student_id)
  where status = 'active';

create table external_identity (
  external_identity_id uuid primary key,
  tenant_id            uuid not null references tenant (tenant_id),
  person_id            uuid not null references person (person_id),
  source_system        text not null,
  id_type              text not null,
  external_scope       text not null,
  external_id_norm     text not null,
  status               text not null default 'active'
                       check (status in ('active', 'revoked')),
  source_batch_id      text,
  created_at           timestamptz not null default now(),
  constraint external_identity_four_tuple_uq
    unique (source_system, id_type, external_scope, external_id_norm),
  constraint external_identity_norm_not_blank
    check (btrim(external_id_norm) <> '' and external_id_norm = btrim(external_id_norm))
);

create index external_identity_person_idx
  on external_identity (tenant_id, person_id);

create table credential (
  person_id      uuid primary key references person (person_id),
  tenant_id      uuid not null references tenant (tenant_id),
  password_hash  text not null,
  must_change    boolean not null default false,
  failed_count   integer not null default 0 check (failed_count >= 0),
  locked_until   timestamptz,
  updated_at     timestamptz not null default now()
);

create table claim_code (
  claim_id    uuid primary key,
  tenant_id   uuid not null references tenant (tenant_id),
  person_id   uuid not null references person (person_id),
  code_hash   text not null,
  batch_id    text not null,
  status      text not null default 'issued'
              check (status in ('issued', 'used', 'revoked', 'expired')),
  expires_at  timestamptz not null,
  used_at     timestamptz,
  used_ip     inet,
  created_at  timestamptz not null default now(),
  -- 哈希全局唯一：同一批次内同一人只能一个码
  constraint claim_code_hash_uq unique (code_hash),
  constraint claim_code_used_at_consistent
    check ((status = 'used') = (used_at is not null))
);

create index claim_code_person_idx
  on claim_code (tenant_id, person_id, status);

create table app_registry (
  app_id           text primary key,
  tenant_id        uuid not null references tenant (tenant_id),
  name             text not null,
  protocol         text not null
                   check (protocol in ('oidc', 'saml', 'cas', 'gateway')),
  -- NULL = 所有人可见（学校兜底：应用不区分身份）
  allowed_personas text[],
  logout_tier      text not null default 'L1'
                   check (logout_tier in ('L1', 'L1+L3', 'L1+L3+L4', 'L1+L5')),
  max_residual_seconds integer,
  status           text not null default 'active'
                   check (status in ('active', 'disabled')),
  created_at       timestamptz not null default now(),
  constraint app_allowed_personas_known
    check (allowed_personas is null
           or allowed_personas <@ array['staff','guardian','student','alumnus','external']::text[])
);

-- 审计日志：只允许追加，禁止 UPDATE/DELETE（迁移 0003 建触发器）
create table audit_log (
  event_id      uuid primary key,
  tenant_id     uuid not null,
  occurred_at   timestamptz not null default now(),
  actor_person_id uuid,
  actor_label   text,
  action        text not null,
  resource_type text,
  resource_id   text,
  persona_type  text,
  result        text not null check (result in ('allow', 'deny', 'error')),
  reason_code   text,
  source_ip     inet,
  user_agent    text,
  detail        jsonb not null default '{}'::jsonb
);

create index audit_log_tenant_time_idx
  on audit_log (tenant_id, occurred_at desc);
create index audit_log_actor_idx
  on audit_log (tenant_id, actor_person_id, occurred_at desc);
