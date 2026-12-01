BEGIN;

ALTER TABLE "Item"
  ADD COLUMN "minimumStock" DECIMAL(20,6) NOT NULL DEFAULT 0,
  ADD COLUMN "maximumStock" DECIMAL(20,6),
  ADD COLUMN "reorderQuantity" DECIMAL(20,6) NOT NULL DEFAULT 0,
  ADD COLUMN "safetyStock" DECIMAL(20,6) NOT NULL DEFAULT 0,
  ADD COLUMN "leadTimeDays" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Item" ADD CONSTRAINT "Item_reorder_policy" CHECK (
  "minimumStock" >= 0 AND "reorderQuantity" >= 0 AND "safetyStock" >= 0 AND "leadTimeDays" BETWEEN 0 AND 3650
  AND ("maximumStock" IS NULL OR "maximumStock" >= greatest("minimumStock", "reorderLevel", "safetyStock"))
);

CREATE TABLE "WarehouseReorderPolicy" (
  "companyId" TEXT NOT NULL,
  "itemId" TEXT NOT NULL,
  "warehouseId" TEXT NOT NULL,
  "minimumStock" DECIMAL(20,6) NOT NULL,
  "maximumStock" DECIMAL(20,6),
  "reorderLevel" DECIMAL(20,6) NOT NULL,
  "reorderQuantity" DECIMAL(20,6) NOT NULL,
  "safetyStock" DECIMAL(20,6) NOT NULL,
  "leadTimeDays" INTEGER NOT NULL,
  CONSTRAINT "WarehouseReorderPolicy_pkey" PRIMARY KEY ("companyId", "itemId", "warehouseId"),
  CONSTRAINT "WarehouseReorderPolicy_itemId_companyId_fkey" FOREIGN KEY ("itemId", "companyId")
    REFERENCES "Item" ("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "WarehouseReorderPolicy_warehouseId_companyId_fkey" FOREIGN KEY ("warehouseId", "companyId")
    REFERENCES "WarehouseLocation" ("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "WarehouseReorderPolicy_bounds" CHECK (
    "minimumStock" >= 0 AND "reorderLevel" >= 0 AND "reorderQuantity" >= 0
    AND "safetyStock" >= 0 AND "leadTimeDays" BETWEEN 0 AND 3650
    AND ("maximumStock" IS NULL OR "maximumStock" >= greatest("minimumStock", "reorderLevel", "safetyStock"))
  )
);
CREATE INDEX "WarehouseReorderPolicy_companyId_warehouseId_idx" ON "WarehouseReorderPolicy" ("companyId", "warehouseId");

COMMIT;
