-- 040: 修复已执行旧 038、真实获批日期已被清空的历史网点。
-- 仅当网点存在已通过的新增网点/历史补审原申请时，按原申请审批轨迹恢复获批日期；
-- 无审批依据的记录继续保留为空等待补审。
UPDATE outlets
SET data=json_set(data,'$.approvedAt',(
  SELECT substr(COALESCE(
    (SELECT json_extract(t.value,'$.executedAt')
     FROM json_each(r.data,'$.trail') t
     WHERE json_extract(t.value,'$.action')='review.request'
       AND json_extract(t.value,'$.after.status')='approved'
     ORDER BY json_extract(t.value,'$.executedAt') DESC LIMIT 1),
    r.created_at),1,10)
  FROM requests r
  WHERE r.status='approved'
    AND json_extract(r.data,'$.type') IN ('newOutlet','outletRecheck')
    AND (
      json_extract(r.data,'$.data.createdOutletId')=outlets.id
      OR json_extract(r.data,'$.data.recheckOutletId')=outlets.id
      OR (r.outlet=outlets.id AND json_extract(r.data,'$.type')='outletRecheck')
    )
  ORDER BY r.created_at DESC LIMIT 1
))
WHERE json_extract(data,'$.approvedAt') IS NULL
  AND EXISTS (
    SELECT 1 FROM requests r
    WHERE r.status='approved'
      AND json_extract(r.data,'$.type') IN ('newOutlet','outletRecheck')
      AND (
        json_extract(r.data,'$.data.createdOutletId')=outlets.id
        OR json_extract(r.data,'$.data.recheckOutletId')=outlets.id
        OR (r.outlet=outlets.id AND json_extract(r.data,'$.type')='outletRecheck')
      )
  );