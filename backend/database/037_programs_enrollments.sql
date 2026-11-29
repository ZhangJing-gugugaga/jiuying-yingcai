-- 037: R05 学员报名与项目课程目录；R04 招生资格回填。存量网点按当时已在营状态视为已获批。
CREATE TABLE programs (id TEXT PRIMARY KEY, owner TEXT, outlet TEXT, status TEXT NOT NULL, month TEXT, version INTEGER, current INTEGER NOT NULL DEFAULT 0, amount_cents INTEGER, data TEXT NOT NULL CHECK(json_valid(data)), created_at TEXT NOT NULL);
CREATE TABLE courses (id TEXT PRIMARY KEY, owner TEXT, outlet TEXT, status TEXT NOT NULL, month TEXT, version INTEGER, current INTEGER NOT NULL DEFAULT 0, amount_cents INTEGER, data TEXT NOT NULL CHECK(json_valid(data)), created_at TEXT NOT NULL);
CREATE TABLE enrollments (id TEXT PRIMARY KEY, owner TEXT, outlet TEXT, status TEXT NOT NULL, month TEXT, version INTEGER, current INTEGER NOT NULL DEFAULT 0, amount_cents INTEGER, data TEXT NOT NULL CHECK(json_valid(data)), created_at TEXT NOT NULL);
CREATE INDEX idx_enrollments_owner ON enrollments(owner,status);
CREATE TABLE enrollment_files (file_id TEXT PRIMARY KEY REFERENCES files(id), enrollment_id TEXT REFERENCES enrollments(id));
ALTER TABLE training_records ADD COLUMN enrollment_id TEXT;
-- 招生资格：历史网点不回填获批日期；存量网点保留原 ID，由总部在原记录补审（outletRecheck）。
