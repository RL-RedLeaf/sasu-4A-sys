-- 0003_enforce.sql —— 把"租户隔离 / 手机号不外泄 / 审计不可改"落成数据库强制约束
--
-- 思路：应用以 sasu_app 角色连接（非超级用户），RLS 对它会真正生效。
-- 每个事务开头必须 set_config('app.tenant_id', <uuid>, true)。
-- 迁移脚本自身以 owner 身份执行，不受 RLS 影响。

-- sasu_app 是应用连接角色（需要 LOGIN）；它是每张表的 RLS 适用对象。
-- sasu_owner 是迁移/建表角色，两者必须分开，否则应用连接天然绕过 RLS。
--
-- 这里的口令是**占位值**，不是可用凭据：迁移只跑一次，若把它带进生产，
-- 等于给所有 RLS 保护开了一个公开入口。真实口令由 `npm run db:migrate`
-- 从 SASU_APP_DB_PASSWORD 读取后 `ALTER ROLE` 覆盖（生产未设置时迁移直接失败）。
create role sasu_app login password 'placeholder-rotate-via-db-migrate';
create role sasu_owner nologin;

-- 审计日志只追加：任何人都不能改历史，删行会直接报错。
create function audit_log_append_only() returns trigger
language plpgsql as $$
begin
  raise exception 'audit_log is append-only (attempted %)', tg_op;
end;
$$;

create trigger audit_log_no_update
  before update or delete on audit_log
  for each row execute function audit_log_append_only();

-- 会话结束原因不可事后改写：登出审计字段一旦写入即锁定。
create function session_end_immutable() returns trigger
language plpgsql as $$
begin
  if old.ended_at is not null
     and (new.ended_at is distinct from old.ended_at
          or new.end_reason is distinct from old.end_reason) then
    raise exception 'session end fields are immutable';
  end if;
  return new;
end;
$$;

create trigger session_end_guard
  before update on session
  for each row execute function session_end_immutable();

-- 身份锚点不可改：person_id 终身不变，合并只能新增关系，不能改主键。
create function person_identity_immutable() returns trigger
language plpgsql as $$
begin
  if new.person_id <> old.person_id or new.tenant_id <> old.tenant_id then
    raise exception 'person_id / tenant_id are immutable';
  end if;
  if new.created_at <> old.created_at then
    raise exception 'person.created_at is immutable';
  end if;
  return new;
end;
$$;

create trigger person_identity_guard
  before update on person
  for each row execute function person_identity_immutable();

-- 所有含租户数据的表启用 RLS。
do $$
declare
  t text;
begin
  foreach t in array array[
    'person', 'persona', 'student', 'class_membership', 'guardian_relation',
    'external_identity', 'credential', 'claim_code', 'app_registry',
    'audit_log', 'session', 'logout_job', 'logout_target',
    'dingtalk_event', 'claim_batch'
  ]
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format($p$create policy %I on %I
      using (tenant_id = current_setting('app.tenant_id', true)::uuid)
      with check (tenant_id = current_setting('app.tenant_id', true)::uuid)$p$,
      t || '_tenant_isolation', t);
    execute format('grant select, insert, update, delete on %I to sasu_app', t);
  end loop;
end;
$$;

-- 租户本身只读：应用不能建租户。
alter table tenant enable row level security;
alter table tenant force row level security;
create policy tenant_isolation on tenant
  using (tenant_id = current_setting('app.tenant_id', true)::uuid);
grant select on tenant to sasu_app;

-- 序列 / 函数授权（目前均为 uuid 默认值，无序列；保留后续迁移位）
grant usage on schema public to sasu_app;

-- 断言：手机号明文不允许出现在任何列名里，防止后来者顺手加一列。
create function forbid_plaintext_phone_column() returns event_trigger
language plpgsql as $$
declare
  cols text;
begin
  select string_agg(table_name || '.' || column_name, ', ')
    into cols
    from information_schema.columns
   where table_schema = 'public'
     and column_name in ('phone', 'mobile', 'phone_number');
  if cols is not null then
    raise exception 'plaintext phone column is forbidden: %', cols;
  end if;
end;
$$;

create event trigger forbid_plaintext_phone_column
  on ddl_command_end
  when tag in ('CREATE TABLE', 'ALTER TABLE', 'CREATE TABLE AS')
  execute function forbid_plaintext_phone_column();
