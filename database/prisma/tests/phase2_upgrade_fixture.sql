\set ON_ERROR_STOP on

BEGIN;
INSERT INTO "Company" (id, name, "updatedAt") VALUES ('phase2-upgrade-company', 'Phase 2 upgrade fixture', CURRENT_TIMESTAMP);
INSERT INTO "CompanyRole" (id, "companyId", code, name, "isSystem") VALUES
  ('phase2-upgrade-admin', 'phase2-upgrade-company', 'COMPANY_ADMIN', 'Company Admin', true),
  ('phase2-upgrade-keeper', 'phase2-upgrade-company', 'STORE_KEEPER', 'Store Keeper', true),
  ('phase2-upgrade-custom', 'phase2-upgrade-company', 'CUSTOM', 'Custom', false);
INSERT INTO "FinancialYear" (id, "companyId", code, timezone, "startDate", "endDate")
VALUES ('phase2-legacy-year', 'phase2-upgrade-company', 'FY2026', 'UTC', '2026-01-01', '2026-12-31');
INSERT INTO "UnitOfMeasure" (id, "companyId", code, name, symbol)
VALUES ('phase2-legacy-unit', 'phase2-upgrade-company', 'EA', 'Each', 'ea');
INSERT INTO "Item" (id, "companyId", code, name, "baseUnitId", "updatedAt")
VALUES ('phase2-legacy-item', 'phase2-upgrade-company', 'LEGACY', 'Legacy item', 'phase2-legacy-unit', CURRENT_TIMESTAMP);
INSERT INTO "WarehouseLocation" (id, "companyId", "warehouseId", type, code, name)
VALUES ('phase2-legacy-location', 'phase2-upgrade-company', 'phase2-legacy-location', 'WAREHOUSE', 'MAIN', 'Main');
INSERT INTO "StockDocument" (id, "companyId", "financialYearId", type, "documentNumber", "effectiveDate", "createdByUserId", "createdAt", "updatedAt")
VALUES
  ('phase2-legacy-document', 'phase2-upgrade-company', 'phase2-legacy-year', 'RECEIPT', 'LEGACY-1', '2026-01-03', 'fixture', '2026-01-03', CURRENT_TIMESTAMP),
  ('phase2-legacy-document-tie', 'phase2-upgrade-company', 'phase2-legacy-year', 'RECEIPT', 'LEGACY-2', '2026-01-02', 'fixture', '2026-01-03', CURRENT_TIMESTAMP),
  ('phase2-legacy-draft', 'phase2-upgrade-company', 'phase2-legacy-year', 'RECEIPT', 'LEGACY-3', '2026-01-03', 'fixture', '2026-01-03', CURRENT_TIMESTAMP);
INSERT INTO "StockDocumentLine" (id, "companyId", "documentId", "lineNumber", "itemId", "locationId",
  "enteredQuantity", "enteredUnitId", "conversionFactor", "baseQuantity", "unitCost", "lineValue")
VALUES ('phase2-legacy-line', 'phase2-upgrade-company', 'phase2-legacy-document', 1, 'phase2-legacy-item', 'phase2-legacy-location',
  4, 'phase2-legacy-unit', 1, 4, 2, 8),
  ('phase2-legacy-line-tie', 'phase2-upgrade-company', 'phase2-legacy-document-tie', 1, 'phase2-legacy-item', 'phase2-legacy-location',
  1, 'phase2-legacy-unit', 1, 1, 2, 2);
UPDATE "StockDocument" SET status = 'POSTED', "postedAt" = '2026-01-03', "postedByUserId" = 'fixture' WHERE id IN ('phase2-legacy-document', 'phase2-legacy-document-tie');
INSERT INTO "StockLedgerEntry" (id, "companyId", "itemId", "locationId", "documentId", "lineId",
  "effectiveDate", "signedBaseQuantity", "signedInventoryValue", "unitCost", "entryType")
VALUES ('phase2-legacy-ledger', 'phase2-upgrade-company', 'phase2-legacy-item', 'phase2-legacy-location',
  'phase2-legacy-document', 'phase2-legacy-line', '2026-01-03', 4, 8, 2, 'RECEIPT'),
  ('phase2-legacy-ledger-tie', 'phase2-upgrade-company', 'phase2-legacy-item', 'phase2-legacy-location',
  'phase2-legacy-document-tie', 'phase2-legacy-line-tie', '2026-01-02', 1, 2, 2, 'RECEIPT');
INSERT INTO "StockBalance" (id, "companyId", "itemId", "locationId", "baseQuantity", "inventoryValue", "updatedAt")
VALUES ('phase2-legacy-balance', 'phase2-upgrade-company', 'phase2-legacy-item', 'phase2-legacy-location', 5, 10, CURRENT_TIMESTAMP);
-- A pre-upgrade receipt and its already committed inverse, netting to zero.
INSERT INTO "StockDocument" (id, "companyId", "financialYearId", type, "documentNumber",
  "effectiveDate", reason, "reversalOfId", "createdByUserId", "createdAt", "updatedAt")
VALUES
  ('phase2-legacy-reversed', 'phase2-upgrade-company', 'phase2-legacy-year', 'RECEIPT',
   'LEGACY-4', '2026-01-01', NULL, NULL, 'fixture', '2026-01-01 01:00', CURRENT_TIMESTAMP),
  ('phase2-legacy-reversal', 'phase2-upgrade-company', 'phase2-legacy-year', 'REVERSAL',
   'LEGACY-5', '2026-01-01', 'Legacy correction', 'phase2-legacy-reversed',
   'fixture', '2026-01-01 02:00', CURRENT_TIMESTAMP);
INSERT INTO "StockDocumentLine" (id, "companyId", "documentId", "lineNumber", "itemId", "locationId",
  "enteredQuantity", "enteredUnitId", "conversionFactor", "baseQuantity", "unitCost", "lineValue")
SELECT d.id || '-line', d."companyId", d.id, 1, 'phase2-legacy-item', 'phase2-legacy-location',
  1, 'phase2-legacy-unit', 1, CASE WHEN d.type = 'REVERSAL' THEN -1 ELSE 1 END, 2, 2
FROM "StockDocument" d WHERE d.id IN ('phase2-legacy-reversed', 'phase2-legacy-reversal');
UPDATE "StockDocument" SET status = 'POSTED', "postedAt" = "createdAt", "postedByUserId" = 'fixture'
WHERE id IN ('phase2-legacy-reversed', 'phase2-legacy-reversal');
INSERT INTO "StockLedgerEntry" (id, "companyId", "itemId", "locationId", "documentId", "lineId",
  "effectiveDate", "signedBaseQuantity", "signedInventoryValue", "unitCost", "entryType", "reversalOfId")
VALUES
  ('phase2-legacy-reversed-ledger', 'phase2-upgrade-company', 'phase2-legacy-item', 'phase2-legacy-location',
   'phase2-legacy-reversed', 'phase2-legacy-reversed-line', '2026-01-01', 1, 2, 2, 'RECEIPT', NULL),
  ('phase2-legacy-reversal-ledger', 'phase2-upgrade-company', 'phase2-legacy-item', 'phase2-legacy-location',
   'phase2-legacy-reversal', 'phase2-legacy-reversal-line', '2026-01-01', -1, -2, 2, 'REVERSAL', 'phase2-legacy-reversed-ledger');
UPDATE "StockDocument" SET status = 'REVERSED', "reversedAt" = '2026-01-01 02:00', "reversedByUserId" = 'fixture'
WHERE id = 'phase2-legacy-reversed';

-- A deliberately authorized legacy operator. Remediation must not grant these
-- permissions to the other legacy roles as a side effect.
INSERT INTO "Permission" (id, key, module, action) VALUES
  ('phase2-legacy-approve', 'inventory.approve', 'inventory', 'approve'),
  ('phase2-legacy-cancel', 'inventory.cancel', 'inventory', 'cancel')
ON CONFLICT (key) DO NOTHING;
INSERT INTO "RolePermission" ("roleId", "permissionId")
SELECT 'phase2-upgrade-admin', id FROM "Permission"
WHERE key IN ('inventory.approve', 'inventory.cancel');

-- Seed the exact pre-snapshot format using the baseline POST hash.
INSERT INTO "StockIdempotencyRecord" (id, "companyId", operation, key, "requestHash", "resultDocumentId")
VALUES ('phase2-legacy-post-claim', 'phase2-upgrade-company', 'post', 'phase2-legacy-post-key',
  'a0b65e88cc4cb01d7997a11d7c45f7f64b4283a8647be54ffd5f9137129f51b3', 'phase2-legacy-document-tie'),
  ('phase2-legacy-reverse-claim', 'phase2-upgrade-company', 'reverse', 'phase2-legacy-reverse-key',
   '6eea1ee88f5e3afca043d8fa12adc247a00bcd57a33e29dc4387fb8ed0a4ee2f', 'phase2-legacy-reversal');
COMMIT;
