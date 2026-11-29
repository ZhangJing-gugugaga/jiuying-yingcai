-- 040 used the UTC prefix or the application date. Match its derived value
-- before correcting it, so a separately recorded approval date survives.
CREATE TABLE outlet_approval_date_review (
 outlet_id TEXT PRIMARY KEY REFERENCES outlets(id), request_id TEXT NOT NULL,
 previous_date TEXT, approval_date TEXT, evidence_source TEXT NOT NULL
);
WITH matched AS (
 SELECT o.id AS outlet_id, r.id AS request_id, r.created_at,
   json_extract(o.data,'$.approvedAt') AS previous_date,
   (SELECT json_extract(t.value,'$.executedAt') FROM json_each(r.data,'$.trail') t
    WHERE json_extract(t.value,'$.action')='review.request' AND json_extract(t.value,'$.after.status')='approved'
    ORDER BY json_extract(t.value,'$.executedAt') DESC LIMIT 1) AS reviewed,
   json_extract(r.data,'$.data.locationReviewedAt') AS location_reviewed,
   (SELECT json_extract(h.value,'$.at') FROM json_each(o.data,'$.locationHistory') h
    WHERE json_extract(h.value,'$.requestId')=r.id ORDER BY json_extract(h.value,'$.at') DESC LIMIT 1) AS history_reviewed,
   -- newOutlet creates the linked outlet in the approval transaction. Use
   -- its own timestamp only when corroborated by the recorded approval day.
   CASE WHEN json_extract(r.data,'$.type')='newOutlet'
     AND json_extract(r.data,'$.data.createdOutletId')=o.id
     AND julianday(json_extract(o.data,'$.createdAt'))>=julianday(r.created_at)
     AND date(json_extract(o.data,'$.createdAt'),'+8 hours')=json_extract(o.data,'$.approvedAt')
    THEN date(json_extract(o.data,'$.createdAt'),'+8 hours') END AS outlet_created_date,
   row_number() OVER (PARTITION BY o.id ORDER BY r.created_at DESC,r.rowid DESC) AS position
 FROM requests r JOIN outlets o ON r.owner=o.owner AND (
   json_extract(r.data,'$.data.createdOutletId')=o.id OR json_extract(r.data,'$.data.recheckOutletId')=o.id
   OR (r.outlet=o.id AND json_extract(r.data,'$.type')='outletRecheck'))
 WHERE r.status='approved' AND json_extract(r.data,'$.type') IN ('newOutlet','outletRecheck')
), dates AS (
 SELECT *,date(reviewed,'+8 hours') AS trail_date,date(location_reviewed,'+8 hours') AS reviewed_date,
   date(history_reviewed,'+8 hours') AS history_date FROM matched
)
INSERT INTO outlet_approval_date_review
 SELECT outlet_id,request_id,previous_date,coalesce(trail_date,reviewed_date,history_date,outlet_created_date),
 CASE WHEN trail_date IS NOT NULL THEN 'approval_trail' WHEN reviewed_date IS NOT NULL THEN 'location_reviewed'
      WHEN history_date IS NOT NULL THEN 'outlet_history' WHEN outlet_created_date IS NOT NULL THEN 'approved_outlet_creation' ELSE 'date_unverified' END
 FROM dates WHERE position=1 AND (previous_date IS NULL OR previous_date=substr(coalesce(reviewed,created_at),1,10));

UPDATE outlets SET data=json_set(data,'$.approvedAt',r.approval_date,'$.approvalRequestId',r.request_id)
 FROM outlet_approval_date_review r WHERE outlets.id=r.outlet_id;
