-- 0010_phone_change_derived.sql —— 换号时级联派生登录名，但不保存明文
--
-- 问题：家长换号后，P2 学生（无本人手机号）的登录名 `家长号.序号` 必须跟着变，
-- 否则会出现「一个号前缀下混两个家庭」+ 解析串号。
--
-- 但库里只有家长号的 HMAC，没有明文，审批时算不出新派生名。
-- 解法：在「申请」这一步用用户输入的新号明文预计算好学生的登录名哈希，
-- 存进本列；审批通过时直接应用，拒绝时丢弃。明文只在请求生命周期内存在。

alter table phone_change
  add column pending_derived_logins jsonb not null default '[]'::jsonb;

comment on column phone_change.pending_derived_logins is
  '申请时用新号明文预计算的学生派生登录名 [{personId, phoneHash, phoneMasked}]；'
  '审批通过时应用到学生 person，拒绝时丢弃。不保存家长号明文';
