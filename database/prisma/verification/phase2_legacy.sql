\set ON_ERROR_STOP on
BEGIN READ ONLY;
SET LOCAL search_path = public, pg_catalog;

WITH ledger AS (
  SELECT "companyId", "itemId", "locationId", sum("signedBaseQuantity") AS qty,
         sum("signedInventoryValue") AS value
  FROM "StockLedgerEntry" GROUP BY 1,2,3
), movement_counts AS (
  SELECT d.id, l.id AS line_id, count(e.id) AS actual,
         CASE WHEN d.type = 'TRANSFER' OR
                   (d.type = 'REVERSAL' AND l."destinationLocationId" IS NOT NULL)
              THEN 2 ELSE 1 END AS expected
  FROM "StockDocument" d
  LEFT JOIN "StockDocumentLine" l ON (l."documentId",l."companyId") = (d.id,d."companyId")
  LEFT JOIN "StockLedgerEntry" e ON (e."lineId",e."documentId",e."companyId") = (l.id,d.id,d."companyId")
  WHERE d.status <> 'DRAFT' GROUP BY d.id,l.id
), chronology AS (
  SELECT e."effectiveDate", max(e."effectiveDate") OVER (
    PARTITION BY e."companyId",e."itemId"
    ORDER BY d."postedAt" NULLS LAST,d."createdAt",d.id
    GROUPS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
  ) AS earlier_max
  FROM "StockLedgerEntry" e JOIN "StockDocument" d ON d.id = e."documentId"
)
SELECT 'negative_balance' AS check_name, count(*) AS findings FROM "StockBalance" WHERE "baseQuantity" < 0
UNION ALL SELECT 'duplicate_inverse_groups', count(*) FROM (
  SELECT 1 FROM "StockLedgerEntry" WHERE "reversalOfId" IS NOT NULL
  GROUP BY "companyId","reversalOfId" HAVING count(*) > 1
) duplicates
UNION ALL SELECT 'balance_quantity_or_value_mismatch', count(*)
FROM ledger x FULL JOIN "StockBalance" b USING ("companyId","itemId","locationId")
WHERE (coalesce(x.qty,0),coalesce(x.value,0)) IS DISTINCT FROM
      (coalesce(b."baseQuantity",0),coalesce(b."inventoryValue",0))
   OR (x."companyId" IS NOT NULL AND b.id IS NULL)
UNION ALL SELECT 'incomplete_documents_or_lines', count(*) FROM movement_counts
WHERE line_id IS NULL OR actual <> expected
UNION ALL SELECT 'invalid_document_metadata', count(*) FROM "StockDocument" d
WHERE (d.status = 'DRAFT' AND (d."postedAt" IS NOT NULL OR d."postedByUserId" IS NOT NULL))
   OR (d.status <> 'DRAFT' AND (d."postedAt" IS NULL OR nullif(btrim(d."postedByUserId"),'') IS NULL))
   OR (d.status = 'REVERSED' AND (d.type IN ('OPENING','REVERSAL') OR d."reversedAt" IS NULL
       OR nullif(btrim(d."reversedByUserId"),'') IS NULL))
   OR (d.status <> 'REVERSED' AND (d."reversedAt" IS NOT NULL OR d."reversedByUserId" IS NOT NULL))
   OR ((d.type = 'REVERSAL') <> (d."reversalOfId" IS NOT NULL))
UNION ALL SELECT 'invalid_movement_header_or_line', count(*)
FROM "StockLedgerEntry" e JOIN "StockDocument" d ON d.id = e."documentId"
JOIN "StockDocumentLine" l ON l.id = e."lineId"
WHERE d.status = 'DRAFT' OR e."entryType" <> d.type OR e."effectiveDate" <> d."effectiveDate"
   OR l."documentId" <> d.id OR l."itemId" <> e."itemId" OR e."signedBaseQuantity" = 0
UNION ALL SELECT 'invalid_inverse_movements', count(*)
FROM "StockLedgerEntry" e JOIN "StockDocument" d ON d.id = e."documentId"
LEFT JOIN "StockLedgerEntry" original ON original.id = e."reversalOfId"
WHERE (d.type <> 'REVERSAL' AND e."reversalOfId" IS NOT NULL)
   OR (d.type = 'REVERSAL' AND (original.id IS NULL OR
       (original."documentId",original."itemId",original."locationId",
        original."signedBaseQuantity",original."signedInventoryValue",original."unitCost")
       IS DISTINCT FROM (d."reversalOfId",e."itemId",e."locationId",
        -e."signedBaseQuantity",-e."signedInventoryValue",e."unitCost")))
UNION ALL SELECT 'unpaired_reversal_documents', count(*)
FROM "StockDocument" d LEFT JOIN "StockDocument" inverse
  ON (inverse."companyId",inverse."reversalOfId") = (d."companyId",d.id)
WHERE d.status = 'REVERSED' AND
  (inverse.type IS DISTINCT FROM 'REVERSAL' OR inverse.status IS DISTINCT FROM 'POSTED'
   OR EXISTS (SELECT 1 FROM "StockLedgerEntry" e WHERE e."documentId" = d.id
      AND NOT EXISTS (SELECT 1 FROM "StockLedgerEntry" i
        WHERE i."documentId" = inverse.id AND i."reversalOfId" = e.id)))
UNION ALL SELECT 'invalid_reversal_parent', count(*)
FROM "StockDocument" d LEFT JOIN "StockDocument" original
  ON (original."companyId",original.id) = (d."companyId",d."reversalOfId")
WHERE d.type = 'REVERSAL' AND (
  original.id IS NULL OR original.status <> 'REVERSED' OR original.type IN ('OPENING','REVERSAL')
  OR d.status <> 'POSTED')
UNION ALL SELECT 'invalid_idempotency_result', count(*)
FROM "StockIdempotencyRecord" r LEFT JOIN "StockDocument" d
  ON (d."companyId",d.id) = (r."companyId",r."resultDocumentId")
WHERE d.id IS NULL OR (r.operation = 'post' AND d.status = 'DRAFT')
  OR (r.operation = 'reverse' AND (d.type <> 'REVERSAL' OR d.status <> 'POSTED'))
UNION ALL SELECT 'effective_date_inversions', count(*) FROM chronology WHERE "effectiveDate" < earlier_max
UNION ALL SELECT 'drafts_behind_item_history', count(*) FROM "StockDocument" d
WHERE d.status = 'DRAFT' AND EXISTS (
  SELECT 1 FROM "StockDocumentLine" l JOIN "StockLedgerEntry" e USING ("companyId","itemId")
  WHERE l."documentId" = d.id AND e."effectiveDate" > d."effectiveDate"
);

SELECT operation, count(*) AS records,
       count(*) FILTER (WHERE "requestHash" !~ '^[a-f0-9]{64}$') AS malformed_hashes
FROM "StockIdempotencyRecord" GROUP BY operation ORDER BY operation;
COMMIT;
