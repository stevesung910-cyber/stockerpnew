import { Prisma } from "../../database/generated";
import { prisma } from "../../database/prisma";

type TrackingFilters = {
  companyId: string;
  search?: string;
  itemId?: string;
  warehouseId?: string;
  locationId?: string;
  categoryId?: string;
  batchNumber?: string;
  serialNumber?: string;
  availableOnly?: boolean;
  parentLocationId?: string;
  financialYearId?: string;
  movementKind?: string;
  type?: string;
  from?: Date;
  to?: Date;
  sort?: "asc" | "desc";
  skip: number;
  take: number;
};

export async function trackingReport(filters: TrackingFilters, report: "batches" | "serials" | "expiry") {
  const { companyId, search, itemId, warehouseId, locationId, categoryId, batchNumber, serialNumber, availableOnly, skip, take } = filters;
  const { from, to, type, sort, parentLocationId, financialYearId, movementKind } = filters;
  const direction = sort === "asc" ? Prisma.sql`ASC` : Prisma.sql`DESC`;
  const activity = Boolean(from || type || financialYearId || movementKind);
  const serials = report === "serials";
  const number = serials ? Prisma.sql`l."serialNumber"` : Prisma.sql`l."batchNumber"`;
  const rows = serials ? Prisma.sql`
    SELECT DISTINCT ON ("serialNumber") "serialNumber", "batchNumber", "itemId", item, "warehouseId", "locationId",
      location, condition, "documentNumber", "entryType", "effectiveDate",
      "signedBaseQuantity" > 0 AS "inStock", "signedBaseQuantity" > 0 AND condition = 'AVAILABLE' AS available
    FROM movements
    ORDER BY "serialNumber", "postingOrder" DESC, "lineNumber" DESC, "signedBaseQuantity" DESC
  ` : Prisma.sql`
    SELECT "batchNumber", "itemId", item, "warehouseId", "locationId", location, condition,
      SUM("signedBaseQuantity") AS "onHandQuantity", SUM("signedInventoryValue") AS "stockValue",
      SUM(CASE WHEN "entryType" IN ('OPENING','RECEIPT') THEN "signedBaseQuantity" ELSE 0 END) AS "receivedQuantity",
      (SELECT min(history."manufacturedOn") FROM movements history
        WHERE history."itemId" = movements."itemId" AND history."batchNumber" = movements."batchNumber") AS "manufacturedOn",
      (SELECT min(history."expiresOn") FROM movements history
        WHERE history."itemId" = movements."itemId" AND history."batchNumber" = movements."batchNumber") AS "expiresOn"
    FROM movements
    GROUP BY "batchNumber", "itemId", item, "warehouseId", "locationId", location, condition
    HAVING SUM("signedBaseQuantity") > 0
  `;
  const status = serials ? Prisma.empty : Prisma.sql`,
    CASE WHEN r."expiresOn" < business.today THEN 'EXPIRED'
      WHEN r."expiresOn" <= business.today + 30 THEN 'NEAR_EXPIRY'
      ELSE 'AVAILABLE' END AS status`;
  const filtersSql = Prisma.sql`
    WHERE true
    ${warehouseId ? Prisma.sql`AND r."warehouseId" = ${warehouseId}` : Prisma.empty}
    ${locationId ? Prisma.sql`AND r."locationId" = ${locationId}` : Prisma.empty}
    ${parentLocationId ? Prisma.sql`AND EXISTS (
      SELECT 1 FROM "WarehouseLocation" loc LEFT JOIN "WarehouseLocation" parent
        ON parent.id = loc."parentId" AND parent."companyId" = loc."companyId"
      WHERE loc.id = r."locationId" AND loc."companyId" = ${companyId}
        AND ${parentLocationId} IN (loc.id, loc."parentId", parent."parentId")
    )` : Prisma.empty}
    ${activity ? Prisma.sql`AND EXISTS (
      SELECT 1 FROM movements m WHERE m."itemId" = r."itemId" AND m."locationId" = r."locationId"
        AND ${serials ? Prisma.sql`m."serialNumber" = r."serialNumber"` : Prisma.sql`m."batchNumber" = r."batchNumber"`}
        ${from ? Prisma.sql`AND m."effectiveDate" >= ${from}::date` : Prisma.empty}
        ${type ? Prisma.sql`AND m."entryType" = ${type}::"StockDocumentType"` : Prisma.empty}
        ${financialYearId ? Prisma.sql`AND m."financialYearId" = ${financialYearId}` : Prisma.empty}
        ${movementKind ? Prisma.sql`AND m."movementKind" = ${movementKind}` : Prisma.empty}
    )` : Prisma.empty}
    ${serials && availableOnly ? Prisma.sql`AND r.available` : Prisma.empty}
    ${report === "expiry" ? Prisma.sql`AND r."expiresOn" <= business.today + 30` : Prisma.empty}
  `;
  const order = serials ? Prisma.sql`r."serialNumber" ${direction}` : Prisma.sql`r."expiresOn" ${direction} NULLS LAST, r."batchNumber", r."itemId", r."locationId"`;
  const result = await prisma.$queryRaw<{ total: number; rows: Prisma.JsonArray }[]>`
    WITH business AS (
      SELECT coalesce(${to ?? null}::date, (CURRENT_TIMESTAMP AT TIME ZONE timezone)::date) AS today FROM "Company" WHERE id = ${companyId}
    ), movements AS (
      SELECT l."batchNumber", l."serialNumber", l."manufacturedOn", l."expiresOn", l."lineNumber",
        e."itemId", e."locationId", e."signedBaseQuantity", e."signedInventoryValue", e."entryType", e."effectiveDate",
        i.name AS item, w."warehouseId", w.name AS location, w."stockCondition" AS condition,
        d."postingOrder", d."documentNumber", d."financialYearId", d."movementKind"
      FROM "StockDocumentLine" l
      JOIN "StockLedgerEntry" e ON e."lineId" = l.id AND e."companyId" = l."companyId"
      JOIN "StockDocument" d ON d.id = e."documentId" AND d."companyId" = e."companyId"
      JOIN "Item" i ON i.id = e."itemId" AND i."companyId" = e."companyId"
      JOIN "WarehouseLocation" w ON w.id = e."locationId" AND w."companyId" = e."companyId"
      CROSS JOIN business
      WHERE l."companyId" = ${companyId} AND ${number} IS NOT NULL AND e."effectiveDate" <= business.today
        ${search ? Prisma.sql`AND (strpos(lower(${number}), lower(${search})) > 0 OR strpos(lower(i.name), lower(${search})) > 0)` : Prisma.empty}
        ${itemId ? Prisma.sql`AND e."itemId" = ${itemId}` : Prisma.empty}
        ${categoryId ? Prisma.sql`AND i."categoryId" = ${categoryId}` : Prisma.empty}
        ${batchNumber ? Prisma.sql`AND l."batchNumber" = ${batchNumber}` : Prisma.empty}
        ${serialNumber ? Prisma.sql`AND l."serialNumber" = ${serialNumber}` : Prisma.empty}
    ), report AS (${rows}), filtered AS (
      SELECT r.* ${status}
      FROM report r CROSS JOIN business
      ${filtersSql}
      ORDER BY ${order}
    ), page AS (
      SELECT to_jsonb(filtered) ${serials ? Prisma.empty : Prisma.sql`
        || jsonb_build_object('availableQuantity', CASE WHEN condition = 'AVAILABLE' AND status <> 'EXPIRED'
          THEN "onHandQuantity"::text ELSE '0' END, 'onHandQuantity', "onHandQuantity"::text, 'stockValue', "stockValue"::text,
                              'receivedQuantity', "receivedQuantity"::text)`} AS row
      FROM filtered OFFSET ${skip} LIMIT ${take}
    )
    SELECT (SELECT count(*)::int FROM filtered) AS total, coalesce(jsonb_agg(row), '[]'::jsonb) AS rows FROM page
  `;
  return result[0];
}

export async function fifoAgeing(filters: TrackingFilters & { asOf?: Date }) {
  const { companyId, skip, take, itemId, warehouseId, locationId, categoryId, batchNumber, serialNumber, search, asOf } = filters;
  const { parentLocationId, from, type, financialYearId, movementKind, sort } = filters;
  const direction = sort === "asc" ? Prisma.sql`ASC` : Prisma.sql`DESC`;
  const result = await prisma.$queryRaw<{ total: number; rows: Prisma.JsonArray }[]>`
    WITH cutoff AS (
      SELECT coalesce(${asOf ?? null}::date, (CURRENT_TIMESTAMP AT TIME ZONE timezone)::date) AS day
      FROM "Company" WHERE id = ${companyId}
    ), layers AS (
      SELECT origin.id, i.id AS "itemId", i.name AS item, w.id AS "locationId", w.name AS location,
        origin."effectiveDate" AS "receivedOn", cutoff.day - origin."effectiveDate" AS "ageDays",
        line."batchNumber", line."serialNumber", sum(a.quantity) AS quantity, sum(a.value) AS value
      FROM "StockFifoAllocation" a
      JOIN "StockLedgerEntry" origin ON origin.id = a."originId" AND origin."companyId" = a."companyId"
      JOIN "StockLedgerEntry" movement ON movement.id = a."entryId" AND movement."companyId" = a."companyId"
      JOIN "StockDocumentLine" line ON line.id = origin."lineId" AND line."companyId" = a."companyId"
      JOIN "Item" i ON i.id = movement."itemId" AND i."companyId" = a."companyId"
      JOIN "WarehouseLocation" w ON w.id = movement."locationId" AND w."companyId" = a."companyId"
      JOIN "StockDocument" doc ON doc.id = origin."documentId" AND doc."companyId" = a."companyId"
      LEFT JOIN "WarehouseLocation" p ON p.id = w."parentId" AND p."companyId" = w."companyId"
      CROSS JOIN cutoff
      WHERE a."companyId" = ${companyId} AND movement."effectiveDate" <= cutoff.day
        ${itemId ? Prisma.sql`AND i.id = ${itemId}` : Prisma.empty}
        ${warehouseId ? Prisma.sql`AND w."warehouseId" = ${warehouseId}` : Prisma.empty}
        ${locationId ? Prisma.sql`AND w.id = ${locationId}` : Prisma.empty}
        ${parentLocationId ? Prisma.sql`AND ${parentLocationId} IN (w.id, w."parentId", p."parentId")` : Prisma.empty}
        ${from ? Prisma.sql`AND origin."effectiveDate" >= ${from}::date` : Prisma.empty}
        ${type ? Prisma.sql`AND origin."entryType" = ${type}::"StockDocumentType"` : Prisma.empty}
        ${financialYearId ? Prisma.sql`AND doc."financialYearId" = ${financialYearId}` : Prisma.empty}
        ${movementKind ? Prisma.sql`AND doc."movementKind" = ${movementKind}` : Prisma.empty}
        ${categoryId ? Prisma.sql`AND i."categoryId" = ${categoryId}` : Prisma.empty}
        ${batchNumber ? Prisma.sql`AND line."batchNumber" = ${batchNumber}` : Prisma.empty}
        ${serialNumber ? Prisma.sql`AND line."serialNumber" = ${serialNumber}` : Prisma.empty}
        ${search ? Prisma.sql`AND (strpos(lower(i.name), lower(${search})) > 0 OR strpos(lower(i.code), lower(${search})) > 0)` : Prisma.empty}
      GROUP BY origin.id, i.id, w.id, cutoff.day, line."batchNumber", line."serialNumber"
      HAVING sum(a.quantity) > 0
    ), page AS (
      SELECT to_jsonb(layers) || jsonb_build_object('quantity', quantity::text, 'value', value::text) AS row
      FROM layers ORDER BY "ageDays" ${direction}, id, "locationId" OFFSET ${skip} LIMIT ${take}
    )
    SELECT (SELECT count(*)::int FROM layers) AS total, coalesce(jsonb_agg(row), '[]'::jsonb) AS rows FROM page
  `;
  return result[0];
}
