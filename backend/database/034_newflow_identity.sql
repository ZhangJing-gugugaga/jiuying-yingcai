-- 034: 新版三方流程 R01 个人身份基础。个人资料按登录主体（owner=actor）一行存储；
-- 旧账号不做资料回填，首次登录后按新版规则补邮箱。forward-only 迁移。
CREATE TABLE personProfiles (id TEXT PRIMARY KEY, owner TEXT, outlet TEXT, status TEXT NOT NULL, month TEXT, version INTEGER, current INTEGER NOT NULL DEFAULT 0, amount_cents INTEGER, data TEXT NOT NULL CHECK(json_valid(data)), created_at TEXT NOT NULL);
CREATE INDEX idx_personProfiles_owner ON personProfiles(owner);
