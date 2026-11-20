-- 0005_login_ticket.sql —— 身份源到 Keycloak 的一次性登录票证
--
-- 票证只保存哈希；明文只在签发响应和兑换请求中出现一次。
-- 该表不是会话，也不是 token 撤销表；Keycloak 仍是唯一会话权威。

create table login_ticket (
  source_system text not null,
  ticket_hash   text not null,
  person_id     uuid not null references person (person_id),
  tenant_id      uuid not null references tenant (tenant_id),
  expires_at    timestamptz not null,
  used_at       timestamptz,
  created_at    timestamptz not null default now(),
  primary key (source_system, ticket_hash),
  constraint login_ticket_hash_not_blank
    check (ticket_hash = btrim(ticket_hash) and btrim(ticket_hash) <> ''),
  constraint login_ticket_expiry_after_created
    check (expires_at > created_at),
  constraint login_ticket_expiry_within_60s
    check (expires_at <= created_at + interval '60 seconds')
);

create index login_ticket_expiry_idx
  on login_ticket (tenant_id, expires_at);

create unique index login_ticket_hash_uq
  on login_ticket (ticket_hash);

alter table login_ticket enable row level security;

create policy login_ticket_tenant_isolation on login_ticket
  using (tenant_id = current_setting('app.tenant_id', true)::uuid)
  with check (tenant_id = current_setting('app.tenant_id', true)::uuid);

grant insert on login_ticket to sasu_app;

-- 兑换发生在租户上下文之外：应用角色只能通过该函数按随机哈希消费一行，
-- 不能直接跨租户读写表。函数归迁移 owner 所有，因此可绕过 RLS。
create or replace function redeem_login_ticket(
  p_ticket_hash text,
  p_source_ip text default null,
  p_user_agent text default null
) returns table (
  status text,
  source_system text,
  person_id uuid,
  tenant_id uuid,
  expires_at timestamptz,
  used_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  redeemed login_ticket%rowtype;
begin
  update login_ticket lt
     set used_at = now()
   where lt.ticket_hash = p_ticket_hash
     and lt.used_at is null
     and lt.expires_at > now()
  returning * into redeemed;

  if found then
    return query select
      'redeemed'::text,
      redeemed.source_system,
      redeemed.person_id,
      redeemed.tenant_id,
      redeemed.expires_at,
      redeemed.used_at;
    return;
  end if;

  select lt.* into redeemed
    from login_ticket lt
   where lt.ticket_hash = p_ticket_hash
   limit 1;

  if not found then
    return query select 'not_found'::text, null::text, null::uuid, null::uuid,
      null::timestamptz, null::timestamptz;
    return;
  end if;

  -- 只回状态，不回身份列：调用方拿不到失效票证绑定的 person_id/tenant_id。
  -- 审计在函数内按该行租户写入，保留 deny 证据但不扩大读取面。
  insert into audit_log
    (event_id, tenant_id, actor_person_id, action, resource_type, resource_id,
     result, reason_code, source_ip, user_agent, detail)
  values
    (md5(random()::text || clock_timestamp()::text)::uuid, redeemed.tenant_id, redeemed.person_id,
     case when redeemed.used_at is not null then 'login_ticket.replay'
          else 'login_ticket.redeem' end,
     'login_ticket', redeemed.source_system, 'deny',
     case when redeemed.used_at is not null then 'LOGIN_TICKET_REPLAY'
          else 'LOGIN_TICKET_EXPIRED' end,
     p_source_ip::inet, p_user_agent,
     jsonb_build_object('sourceSystem', redeemed.source_system));

  return query select
    case
      when redeemed.used_at is not null then 'replay'::text
      else 'expired'::text
    end,
    null::text,
    null::uuid,
    null::uuid,
    null::timestamptz,
    null::timestamptz;
end;
$$;

revoke all on function redeem_login_ticket(text, text, text) from public;
grant execute on function redeem_login_ticket(text, text, text) to sasu_app;
