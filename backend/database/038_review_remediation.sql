-- 038: 退回整改配套迁移。
-- 1) 微信身份绑定按个人 subject 隔离（同主体多负责人各自绑定，不互相覆盖）。
ALTER TABLE identity_bindings ADD COLUMN subject TEXT;
UPDATE identity_bindings SET subject=actor WHERE subject IS NULL;
CREATE INDEX idx_identity_bindings_actor_subject ON identity_bindings(actor,subject);

-- 2) 撤回 037 对历史网点的批量获批回填：回填特征为 approvedAt = 创建日期，
--    且没有任何已通过的新增网点/历史补审原申请作为审批证据。正常审批会在批准当天建档，
--    因此不能用“获批日期等于创建日期”单独判定误填。
UPDATE outlets SET data=json_remove(data,'$.approvedAt')
 WHERE json_extract(data,'$.approvedAt')=substr(created_at,1,10)
   AND NOT EXISTS (
     SELECT 1 FROM requests r
     WHERE r.status='approved'
       AND json_extract(r.data,'$.type') IN ('newOutlet','outletRecheck')
       AND (
         json_extract(r.data,'$.data.createdOutletId')=outlets.id
         OR json_extract(r.data,'$.data.recheckOutletId')=outlets.id
         OR (r.outlet=outlets.id AND json_extract(r.data,'$.type')='outletRecheck')
       )
   );

-- 3) 渠道迟到成功等资金异常登记表（不自动入账，交总部核对）。
CREATE TABLE franchise_payment_exceptions (
  id TEXT PRIMARY KEY,
  payment_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  provider_transaction TEXT,
  reason TEXT NOT NULL,
  amount_cents INTEGER,
  observed_by TEXT NOT NULL,
  request_id TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL,
  UNIQUE(payment_id,provider_transaction)
);

-- 4) 同主体负责人个人网点授权（NULL=沿用主体全部网点，兼容存量账号）。
ALTER TABLE accounts ADD COLUMN outlet_scope TEXT;