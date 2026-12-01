-- 0008_phone_change.sql —— 手机号换绑（AC-06 的另一半）
--
-- 设计文档 §7.2 要求：换号后旧号「标记为历史，保留记录，不删除」。
-- 旧号是登录名，一旦被运营商回收给陌生人，保留它的登录能力就等于交出账号，
-- 所以这里不做「新旧号并存登录」：审批通过即原子切换，旧号只以哈希形式留档，
-- 用于审计与申诉核对，不再参与登录查询。
--
-- 不存明文：old/new 都只存 HMAC 哈希 + 脱敏串，与 person 表口径一致。

create table phone_change (
  change_id        uuid primary key,
  tenant_id        uuid not null references tenant (tenant_id),
  person_id        uuid not null references person (person_id),
  old_phone_hash   text,
  old_phone_masked text,
  new_phone_hash   text not null,
  new_phone_masked text not null,
  status           text not null default 'pending'
                   check (status in ('pending', 'approved', 'rejected', 'cancelled')),
  requested_at     timestamptz not null default now(),
  requested_ip     inet,
  decided_by       uuid,
  decided_at       timestamptz,
  decision_reason  text,
  constraint phone_change_masked_consistent
    check ((old_phone_hash is null) = (old_phone_masked is null)),
  constraint phone_change_new_not_blank
    check (btrim(new_phone_hash) <> ''),
  constraint phone_change_decided_consistent
    check ((status in ('approved', 'rejected')) = (decided_at is not null))
);

-- 同一人同时只能有一个待审批申请：防止连点或并发提交产生多条 pending。
create unique index phone_change_pending_uq
  on phone_change (tenant_id, person_id)
  where status = 'pending';

create index phone_change_person_idx
  on phone_change (tenant_id, person_id, requested_at desc);

alter table phone_change enable row level security;
alter table phone_change force row level security;

create policy phone_change_tenant_isolation on phone_change
  using (tenant_id = current_setting('app.tenant_id', true)::uuid)
  with check (tenant_id = current_setting('app.tenant_id', true)::uuid);

grant select, insert, update on phone_change to sasu_app;

comment on table phone_change is
  '手机号换绑申请与历史：审批通过即原子切换 person.phone_hash，旧号只留哈希用于审计，'
  '不再具备登录能力（二次放号风险）；本期核验方式为管理员人工核验';
