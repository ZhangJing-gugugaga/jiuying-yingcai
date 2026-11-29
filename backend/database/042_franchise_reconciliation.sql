-- Link every exceptional refund to its own capture. A later valid capture may
-- belong to the same business order and must retain its entitlement.
ALTER TABLE franchiseRefundOrders ADD COLUMN exception_id TEXT REFERENCES franchise_payment_exceptions(id);
CREATE UNIQUE INDEX franchise_exception_refund_active ON franchiseRefundOrders(exception_id)
 WHERE exception_id IS NOT NULL AND status IN ('pending','success');
ALTER TABLE franchise_payment_exceptions ADD COLUMN resolution_evidence TEXT;

-- Pre-042 closure stored only an operator's note. Preserve it for review.
UPDATE franchise_payment_exceptions SET status='open',
 resolution_evidence=json_object('legacyResolution',resolution,'legacyResolvedAt',resolved_at,'legacyResolvedBy',resolved_by),
 resolved_at=NULL,resolved_by=NULL,resolution=NULL
 WHERE status='resolved' AND (resolution LIKE 'refunded:%' OR resolution LIKE 'dismissed:%');
UPDATE franchisePaymentOrders SET status='reconciliation'
 WHERE status='success' AND payment_id IN (
  SELECT e.payment_id FROM franchise_payment_exceptions e JOIN franchiseOrders o ON o.id=e.order_id
  WHERE e.status='open' AND NOT (o.status IN ('confirmed','paid_pending_confirm')
   AND json_extract(o.data,'$.paymentId') IS e.payment_id));

-- A terminal checkout used to cancel a still-price-locked order. Restore
-- only the latest order when its capture definitely ended without payment.
UPDATE franchiseOrders AS o SET status='pending_payment',data=json_set(data,'$.status','pending_payment')
 WHERE o.status IN ('cancelled','payment_failed') AND json_extract(o.data,'$.lockedUntil')>strftime('%Y-%m-%dT%H:%M:%fZ','now')
 AND EXISTS (SELECT 1 FROM franchisePaymentOrders p WHERE p.payment_id=json_extract(o.data,'$.paymentId') AND p.status IN ('cancelled','failed'))
 AND NOT EXISTS (SELECT 1 FROM franchiseOrders s WHERE s.owner=o.owner AND s.id<>o.id
  AND (s.rowid>o.rowid OR s.status IN ('pending_payment','paid_pending_confirm','confirmed')));
