-- 039: 二审退回整改配套迁移。
-- 1) 微信绑定按个人 subject 隔离：010 的 UNIQUE(provider,actor) 会让同主体两名负责人
--    只能保留一份绑定。重建表为 UNIQUE(provider,actor,subject)，保留既有绑定。
CREATE TABLE identity_bindings_next (
  provider TEXT NOT NULL,
  external_hash TEXT NOT NULL,
  actor TEXT NOT NULL REFERENCES users(actor),
  binding_version INTEGER NOT NULL,
  encrypted_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  subject TEXT NOT NULL,
  PRIMARY KEY(provider,external_hash),
  UNIQUE(provider,actor,subject)
);
INSERT OR REPLACE INTO identity_bindings_next
  (provider,external_hash,actor,binding_version,encrypted_id,created_at,subject)
SELECT provider,external_hash,actor,binding_version,encrypted_id,created_at,COALESCE(subject,actor)
FROM identity_bindings ORDER BY created_at;
DROP TABLE identity_bindings;
ALTER TABLE identity_bindings_next RENAME TO identity_bindings;
CREATE INDEX idx_identity_bindings_actor_subject ON identity_bindings(actor,subject);

-- 2) 渠道迟到成功等异常的处置留痕（核清/退款/补记/驳回）。
ALTER TABLE franchise_payment_exceptions ADD COLUMN resolved_at TEXT;
ALTER TABLE franchise_payment_exceptions ADD COLUMN resolved_by TEXT;
ALTER TABLE franchise_payment_exceptions ADD COLUMN resolution TEXT;