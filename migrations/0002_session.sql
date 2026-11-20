-- 0002_session.sql —— 会话、登出编排、事件去重（调研报告 §6 / 05 §3）

-- Keycloak 会话的只读镜像。
--
-- 这不是会话权威，也不得用于授权判断。session_id 就是 Keycloak 的 sid；
-- 保留此表只为管理端排障、登出任务与审计关联。当前身份/当前孩子以
-- Keycloak 会话 notes + token claims 为准，broker 不在这里做二次裁决。
create table session (
  session_id    text primary key,
  tenant_id     uuid not null references tenant (tenant_id),
  person_id     uuid not null references person (person_id),
  persona_id    uuid not null references persona (persona_id),
  current_student_id uuid,
  auth_epoch    bigint not null,
  amr           text[] not null default '{}',
  client_id     text not null,
  created_at    timestamptz not null default now(),
  last_seen_at  timestamptz not null default now(),
  ended_at      timestamptz,
  end_reason    text
);

create index session_active_idx
  on session (tenant_id, person_id)
  where ended_at is null;

-- 登出编排：记录每类应用的实测残留。session_id 为 Keycloak sid。
create table logout_job (
  job_id        uuid primary key,
  tenant_id     uuid not null references tenant (tenant_id),
  session_id    text,
  person_id     uuid not null,
  triggered_by  text not null
                check (triggered_by in ('user', 'admin', 'merge', 'idle', 'replay')),
  action        text not null
                check (action in ('A', 'B', 'C')),
  requested_at  timestamptz not null default now(),
  completed_at  timestamptz,
  result        text not null default 'pending'
                check (result in ('pending', 'done', 'partial', 'failed'))
);

create table logout_target (
  tenant_id       uuid not null references tenant (tenant_id),
  job_id          uuid not null references logout_job (job_id),
  app_id          text not null references app_registry (app_id),
  tier            text not null,
  status          text not null default 'pending'
                  check (status in ('pending', 'sent', 'acked', 'failed', 'skipped')),
  attempted_at    timestamptz,
  residual_seconds integer,
  detail          text,
  primary key (job_id, app_id)
);

-- 钉钉事件去重：按 EventId，幂等重放不重复处理。
create table dingtalk_event (
  event_id      text primary key,
  tenant_id     uuid not null references tenant (tenant_id),
  corp_id       text not null,
  event_type    text not null,
  user_id       text,
  version       bigint,
  received_at   timestamptz not null default now(),
  processed_at  timestamptz,
  result        text not null default 'pending'
                check (result in ('pending', 'applied', 'ignored', 'failed')),
  detail        jsonb not null default '{}'::jsonb
);

create index dingtalk_event_sync_idx
  on dingtalk_event (tenant_id, corp_id, user_id, version desc);

-- 认领码导出批次：明文只在导出时出现一次，库里只留计数与哈希。
create table claim_batch (
  batch_id      text primary key,
  tenant_id     uuid not null references tenant (tenant_id),
  class_scope   text,
  code_count    integer not null check (code_count > 0),
  created_by    uuid not null,
  created_at    timestamptz not null default now(),
  exported_at   timestamptz,
  revoked_at    timestamptz,
  expires_at    timestamptz not null
);
