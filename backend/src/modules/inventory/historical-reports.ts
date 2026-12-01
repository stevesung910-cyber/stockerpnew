import { prisma } from "../../database/prisma";
import { Prisma } from "../../database/generated";
import { parseInventoryFilters } from "./ledger-filters";

export async function historicalReport(
  companyId: string, input: unknown, skip: number, take: number, ageing: boolean
) {
  const f = parseInventoryFilters(input);
  const sort = f.sort === "asc" ? Prisma.sql`ASC` : Prisma.sql`DESC`;
  const scope = Prisma.sql`
    ${f.itemId ? Prisma.sql`AND e."itemId" = ${f.itemId}` : Prisma.empty}
    ${f.categoryId ? Prisma.sql`AND i."categoryId" = ${f.categoryId}` : Prisma.empty}
    ${f.warehouseId ? Prisma.sql`AND w."warehouseId" = ${f.warehouseId}` : Prisma.empty}
    ${f.locationId ? Prisma.sql`AND w.id = ${f.locationId}` : Prisma.empty}
    ${f.parentLocationId ? Prisma.sql`AND ${f.parentLocationId} IN (w.id, w."parentId", p."parentId")` : Prisma.empty}
    ${f.batchNumber ? Prisma.sql`AND l."batchNumber" = ${f.batchNumber}` : Prisma.empty}
    ${f.serialNumber ? Prisma.sql`AND l."serialNumber" = ${f.serialNumber}` : Prisma.empty}
    ${f.financialYearId && !ageing ? Prisma.sql`AND d."financialYearId" = ${f.financialYearId}` : Prisma.empty}
    ${f.type && !ageing ? Prisma.sql`AND e."entryType" = ${f.type}::"StockDocumentType"` : Prisma.empty}
    ${f.movementKind && !ageing ? Prisma.sql`AND d."movementKind" = ${f.movementKind}` : Prisma.empty}
    ${f.search ? Prisma.sql`AND (strpos(lower(i.name),lower(${f.search})) > 0 OR strpos(lower(i.code),lower(${f.search})) > 0)` : Prisma.empty}
  `;
  const grouped = ageing ? Prisma.sql`
    , active AS (
      SELECT m.* FROM movements m WHERE m."reversalOfId" IS NULL AND NOT EXISTS (
        SELECT 1 FROM "StockLedgerEntry" reversed
        WHERE reversed."companyId" = ${companyId} AND reversed."reversalOfId" = m.id AND reversed."effectiveDate" <= m.cutoff
      )
    ), consumption AS (
      SELECT "itemId", "locationId", "batchNumber", "serialNumber",
        sum(greatest(-"signedBaseQuantity",0)) AS used
      FROM active GROUP BY "itemId", "locationId", "batchNumber", "serialNumber"
    ), arrivals AS (
      SELECT a.*, sum("signedBaseQuantity") OVER (
        PARTITION BY a."itemId", a."locationId", a."batchNumber", a."serialNumber"
        ORDER BY a."postingOrder", a."lineNumber", a.id ROWS UNBOUNDED PRECEDING
      ) AS cumulative
      FROM active a WHERE a."signedBaseQuantity" > 0
    ), positions AS (
      SELECT a.id, a."itemId", a.item, a."locationId", a.location, a.condition, a."batchNumber", a."serialNumber",
        a."effectiveDate" AS "receivedOn", a.cutoff - a."effectiveDate" AS "ageDays",
        least(a."signedBaseQuantity", a.cumulative - c.used)::text AS quantity
      FROM arrivals a JOIN consumption c ON c."itemId" = a."itemId" AND c."locationId" = a."locationId"
        AND c."batchNumber" IS NOT DISTINCT FROM a."batchNumber" AND c."serialNumber" IS NOT DISTINCT FROM a."serialNumber"
      WHERE a.cumulative > c.used
        ${f.from ? Prisma.sql`AND a."effectiveDate" >= ${f.from}::date` : Prisma.empty}
        ${f.type ? Prisma.sql`AND a."entryType" = ${f.type}::"StockDocumentType"` : Prisma.empty}
        ${f.financialYearId ? Prisma.sql`AND a."financialYearId" = ${f.financialYearId}` : Prisma.empty}
        ${f.movementKind ? Prisma.sql`AND a."movementKind" = ${f.movementKind}` : Prisma.empty}
    )
  ` : Prisma.sql`
    , positions AS (
      SELECT "itemId", item, "locationId", location, condition, "batchNumber", "serialNumber", cutoff,
        sum("signedBaseQuantity")::text AS quantity, sum("signedInventoryValue")::text AS value,
        coalesce(sum("signedBaseQuantity") FILTER (WHERE "effectiveDate" < ${f.from ?? null}::date),0)::text AS "openingQuantity",
        coalesce(sum(greatest("signedBaseQuantity",0)) FILTER (
          WHERE ${f.from ?? null}::date IS NULL OR "effectiveDate" >= ${f.from ?? null}::date),0)::text AS inward,
        coalesce(sum(greatest(-"signedBaseQuantity",0)) FILTER (
          WHERE ${f.from ?? null}::date IS NULL OR "effectiveDate" >= ${f.from ?? null}::date),0)::text AS outward
      FROM movements GROUP BY "itemId", item, "locationId", location, condition, "batchNumber", "serialNumber", cutoff
      HAVING sum("signedBaseQuantity") <> 0 OR sum("signedInventoryValue") <> 0 OR ${f.from ?? null}::date IS NOT NULL
    )
  `;
  const order = ageing
    ? Prisma.sql`"ageDays" ${sort}, id`
    : Prisma.sql`item ${sort}, "itemId", "locationId", "batchNumber", "serialNumber"`;
  const [result] = await prisma.$queryRaw<{ rows: Prisma.JsonArray; total: number }[]>`
    WITH period AS (
      SELECT coalesce(${f.to ?? null}::date,(CURRENT_TIMESTAMP AT TIME ZONE timezone)::date) AS cutoff
      FROM "Company" WHERE id = ${companyId}
    ), movements AS (
      SELECT e.*, i.name AS item, w.name AS location, w."stockCondition" AS condition, l."batchNumber", l."serialNumber",
        d."postingOrder", l."lineNumber", d."financialYearId", d."movementKind", period.cutoff
      FROM "StockLedgerEntry" e
      JOIN "StockDocumentLine" l ON l.id = e."lineId" AND l."companyId" = e."companyId"
      JOIN "StockDocument" d ON d.id = e."documentId" AND d."companyId" = e."companyId"
      JOIN "Item" i ON i.id = e."itemId" AND i."companyId" = e."companyId"
      JOIN "WarehouseLocation" w ON w.id = e."locationId" AND w."companyId" = e."companyId"
      LEFT JOIN "WarehouseLocation" p ON p.id = w."parentId" AND p."companyId" = w."companyId"
      CROSS JOIN period
      WHERE e."companyId" = ${companyId} AND e."effectiveDate" <= period.cutoff
        ${ageing ? Prisma.sql`AND e."valuationMethod" = 'WEIGHTED_AVERAGE'` : Prisma.empty}
        ${scope}
    ) ${grouped}, page AS (SELECT * FROM positions ORDER BY ${order} OFFSET ${skip} LIMIT ${take})
    SELECT (SELECT count(*)::int FROM positions) AS total, coalesce(jsonb_agg(to_jsonb(page)), '[]'::jsonb) AS rows FROM page
  `;
  return result;
}
