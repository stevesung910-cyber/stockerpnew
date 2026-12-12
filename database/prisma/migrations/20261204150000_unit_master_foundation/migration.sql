-- CreateEnum
CREATE TYPE "UnitCategory" AS ENUM ('LENGTH', 'AREA', 'WEIGHT', 'VOLUME', 'COUNT', 'PACKAGING', 'TIME', 'SERVICE', 'CUSTOM');

-- AlterTable
ALTER TABLE "UnitOfMeasure" ADD COLUMN     "category" "UnitCategory",
ADD COLUMN     "factorToCanonical" DECIMAL(30,12),
ADD COLUMN     "gstUqcCode" TEXT,
ADD COLUMN     "isSystemDefined" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE INDEX "UnitOfMeasure_companyId_category_active_idx" ON "UnitOfMeasure"("companyId", "category", "active");

