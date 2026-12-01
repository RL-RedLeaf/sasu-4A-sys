-- 0007_claim_batch.sql —— 认领码批次的完整性约束
--
-- claim_batch / claim_code 表在 0001/0002 已建，这里只补两条本批次发放依赖的约束：
--
-- 1. 同一人在同一批次只能有一个「有效（issued）」码。
--    没有这条，重跑一次生成就会给同一个人发两个可用码，作废时也容易漏。
--    只约束 issued：used/revoked/expired 的历史行不受影响，便于留痕。
--
-- 2. 批次号 + 计数需要能按租户检索，补一个索引。

create unique index claim_code_batch_person_uq
  on claim_code (tenant_id, person_id, batch_id)
  where status = 'issued';

create index claim_batch_tenant_created_idx
  on claim_batch (tenant_id, created_at desc);

comment on table claim_batch is
  '认领码导出批次：明文码只在生成响应里出现一次，库里只留 argon2id 哈希与计数；'
  '清单丢失时整批作废重发，不做二次导出';

comment on column claim_batch.exported_at is
  '清单生成（即明文交付）的时刻；与 created_at 同一次事务写入，之后不可再取明文';
