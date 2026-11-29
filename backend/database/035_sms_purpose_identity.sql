-- 035: R01 扩展短信验证用途。identity_phone 用于已登录会话的本机号验证与换号。
CREATE TABLE sms_challenges_v2(id TEXT PRIMARY KEY, phone_hash TEXT NOT NULL, actor TEXT REFERENCES users(actor), binding_version INTEGER, code_hash TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER,
  purpose TEXT NOT NULL DEFAULT 'partner_login' CHECK(purpose IN ('partner_login', 'staff_login', 'identity_phone')));
INSERT INTO sms_challenges_v2 SELECT id,phone_hash,actor,binding_version,code_hash,status,attempts,created_at,expires_at,used_at,purpose FROM sms_challenges;
DROP TABLE sms_challenges;
ALTER TABLE sms_challenges_v2 RENAME TO sms_challenges;
CREATE INDEX sms_phone_created ON sms_challenges(phone_hash,created_at);
CREATE INDEX sms_purpose_created ON sms_challenges(purpose,phone_hash,created_at);
