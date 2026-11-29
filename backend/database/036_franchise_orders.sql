-- 036: R02/R03 加盟费订单、资金申请与渠道支付/退款记录。金额一律整数分。
-- 新版允许同一加盟主体关联多名负责人账号，替换旧的 owner 唯一约束；唯一性改由手机号保证。
DROP INDEX IF EXISTS account_owner_unique;
CREATE INDEX idx_accounts_owner ON accounts(owner);
CREATE TABLE franchisePlans (id TEXT PRIMARY KEY, owner TEXT, outlet TEXT, status TEXT NOT NULL, month TEXT, version INTEGER, current INTEGER NOT NULL DEFAULT 0, amount_cents INTEGER NOT NULL, data TEXT NOT NULL CHECK(json_valid(data)), created_at TEXT NOT NULL);
CREATE TABLE franchiseOrders (id TEXT PRIMARY KEY, owner TEXT, outlet TEXT, status TEXT NOT NULL, month TEXT, version INTEGER, current INTEGER NOT NULL DEFAULT 0, amount_cents INTEGER, data TEXT NOT NULL CHECK(json_valid(data)), created_at TEXT NOT NULL);
CREATE INDEX idx_franchiseOrders_owner ON franchiseOrders(owner,status);
CREATE TABLE franchiseFundRequests (id TEXT PRIMARY KEY, owner TEXT, outlet TEXT, status TEXT NOT NULL, month TEXT, version INTEGER, current INTEGER NOT NULL DEFAULT 0, amount_cents INTEGER, data TEXT NOT NULL CHECK(json_valid(data)), created_at TEXT NOT NULL);
CREATE INDEX idx_franchiseFundRequests_order ON franchiseFundRequests(owner,status);
CREATE TABLE franchiseImports (id TEXT PRIMARY KEY, owner TEXT, outlet TEXT, status TEXT NOT NULL, month TEXT, version INTEGER, current INTEGER NOT NULL DEFAULT 0, amount_cents INTEGER, data TEXT NOT NULL CHECK(json_valid(data)), created_at TEXT NOT NULL);
CREATE TABLE franchisePaymentOrders (
  payment_id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES franchiseOrders(id),
  out_trade_no TEXT NOT NULL UNIQUE,
  channel TEXT NOT NULL,
  adapter_mode TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'CNY',
  merchant_id TEXT,
  app_id TEXT,
  actor TEXT NOT NULL REFERENCES users(actor),
  binding_version INTEGER NOT NULL,
  payer_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK(amount_cents>0),
  prepay_id TEXT,
  provider_transaction TEXT UNIQUE,
  last_error TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  query_attempts INTEGER NOT NULL DEFAULT 0,
  next_query_at TEXT
);
CREATE UNIQUE INDEX franchise_payment_active_order ON franchisePaymentOrders(order_id) WHERE status IN ('creating','pending','success');
CREATE TABLE franchise_notifications(id TEXT PRIMARY KEY, payment_id TEXT, refund_id TEXT, body_digest TEXT NOT NULL, received_at TEXT NOT NULL);
CREATE TABLE franchisePaymentIdempotency(subject TEXT NOT NULL, request_key TEXT NOT NULL, order_id TEXT NOT NULL, payment_id TEXT NOT NULL REFERENCES franchisePaymentOrders(payment_id), PRIMARY KEY(subject,request_key));
CREATE TABLE franchiseRefundOrders (
  id TEXT PRIMARY KEY,
  payment_id TEXT NOT NULL REFERENCES franchisePaymentOrders(payment_id),
  order_id TEXT NOT NULL REFERENCES franchiseOrders(id),
  request_id TEXT REFERENCES franchiseFundRequests(id),
  channel TEXT NOT NULL,
  adapter_mode TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'CNY',
  merchant_id TEXT,
  app_id TEXT,
  amount_cents INTEGER NOT NULL CHECK(amount_cents>0),
  status TEXT NOT NULL,
  provider_refund_id TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  query_attempts INTEGER NOT NULL DEFAULT 0,
  next_query_at TEXT
);
CREATE INDEX idx_franchiseRefundOrders_payment ON franchiseRefundOrders(payment_id,status);
