-- 0004_auth_state.sql —— OAuth state / authCode 的 PostgreSQL 持久化
--
-- 该表不是会话表，也没有 tenant_id；state 哈希本身是不可猜测的一次性令牌。
-- 为避免把租户 RLS 模拟成“全租户可写”，这里使用显式内部作用位保护。

create table auth_state (
  source_system text not null,
  state_hash    text not null,
  payload       jsonb not null default '{}'::jsonb,
  expires_at    timestamptz not null,
  used_at       timestamptz,
  created_at    timestamptz not null default now(),
  primary key (source_system, state_hash),
  constraint auth_state_hash_not_blank
    check (state_hash = btrim(state_hash) and btrim(state_hash) <> '')
);

create index auth_state_expiry_idx
  on auth_state (source_system, expires_at);

alter table auth_state enable row level security;
alter table auth_state force row level security;

create policy auth_state_internal_scope on auth_state
  using (current_setting('app.auth_state', true) = 'internal')
  with check (current_setting('app.auth_state', true) = 'internal');

grant select, insert, update on auth_state to sasu_app;
