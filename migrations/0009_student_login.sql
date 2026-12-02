-- 0009_student_login.sql —— 学生独立账号（P1）所需的 schema 变更
--
-- 1. claim_batch 记录发放对象：家长批次与学生批次必须可区分，
--    否则作废/重发时无法判断这批码是发给谁、该不该连带处理。
-- 2. person.phone_hash 的语义扩展：学生无本人手机号时，这里存的是
--    「家长号.序号」派生登录名的哈希，不再只是手机号。
--    列名保留（改名要迁移全部查询路径），用注释说明。

alter table claim_batch
  add column audience text not null default 'guardian'
  check (audience in ('guardian', 'student'));

comment on column claim_batch.audience is
  '发放对象：guardian=家长，student=学生本人；同一班级会分别产生两个批次';

comment on column person.phone_hash is
  '登录名哈希（HMAC），不一定是纯手机号：学生无本人号时为「家长号.序号」派生名的哈希；'
  '仍然只用于登录查号，不参与身份判定';

comment on column person.phone_masked is
  '登录名脱敏串：纯手机号形如 138****0001，派生名形如 138****0001.1';
