BEGIN;

-- CreateEnum
CREATE TYPE "TradeFundsKind" AS ENUM ('CUSTOMER_ADVANCE', 'CUSTOMER_RECEIPT', 'CUSTOMER_REFUND', 'SUPPLIER_ADVANCE', 'SUPPLIER_PAYMENT', 'SUPPLIER_REFUND');

-- CreateTable
CREATE TABLE "TradeFunds" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "kind" "TradeFundsKind" NOT NULL,
    "number" TEXT NOT NULL,
    "status" "TradeStatus" NOT NULL DEFAULT 'DRAFT',
    "customerId" TEXT,
    "supplierId" TEXT,
    "financialYearId" TEXT NOT NULL,
    "effectiveDate" DATE NOT NULL,
    "currency" TEXT NOT NULL,
    "amount" DECIMAL(20,2) NOT NULL,
    "method" TEXT NOT NULL,
    "externalReference" TEXT NOT NULL,
    "sourceId" TEXT,
    "postedAt" TIMESTAMP(3),
    "reversedOn" DATE,
    "reversalFinancialYearId" TEXT,
    "reversalReason" TEXT,
    "reversalHash" TEXT,
    "idempotencyKey" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TradeFunds_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TradeFunds_companyId_kind_createdAt_idx" ON "TradeFunds"("companyId", "kind", "createdAt");

-- CreateIndex
CREATE INDEX "TradeFunds_companyId_sourceId_idx" ON "TradeFunds"("companyId", "sourceId");

-- CreateIndex
CREATE UNIQUE INDEX "TradeFunds_id_companyId_key" ON "TradeFunds"("id", "companyId");

-- CreateIndex
CREATE UNIQUE INDEX "TradeFunds_companyId_idempotencyKey_key" ON "TradeFunds"("companyId", "idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "TradeFunds_companyId_number_key" ON "TradeFunds"("companyId", "number");

-- AddForeignKey
ALTER TABLE "TradeFunds" ADD CONSTRAINT "TradeFunds_customerId_companyId_fkey" FOREIGN KEY ("customerId", "companyId") REFERENCES "Customer"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TradeFunds" ADD CONSTRAINT "TradeFunds_supplierId_companyId_fkey" FOREIGN KEY ("supplierId", "companyId") REFERENCES "Supplier"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TradeFunds" ADD CONSTRAINT "TradeFunds_financialYearId_companyId_fkey" FOREIGN KEY ("financialYearId", "companyId") REFERENCES "FinancialYear"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TradeFunds" ADD CONSTRAINT "TradeFunds_reversalFinancialYearId_companyId_fkey" FOREIGN KEY ("reversalFinancialYearId", "companyId") REFERENCES "FinancialYear"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TradeFunds" ADD CONSTRAINT "TradeFunds_sourceId_companyId_fkey" FOREIGN KEY ("sourceId", "companyId") REFERENCES "TradeFunds"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "TradeFunds" ADD CONSTRAINT "TradeFunds_valid_shape" CHECK (
  amount > 0 AND method IN ('CASH', 'BANK')
  AND CASE WHEN kind::text LIKE 'CUSTOMER_%' THEN "customerId" IS NOT NULL AND "supplierId" IS NULL
    ELSE "supplierId" IS NOT NULL AND "customerId" IS NULL END
  AND (kind IN ('CUSTOMER_REFUND', 'SUPPLIER_REFUND')) = ("sourceId" IS NOT NULL)
  AND ("postedAt" IS NULL OR status = 'APPROVED')
  AND ("reversedOn" IS NULL) = ("reversalFinancialYearId" IS NULL)
  AND ("reversedOn" IS NULL) = ("reversalReason" IS NULL)
  AND ("reversedOn" IS NULL) = ("reversalHash" IS NULL)
  AND ("reversedOn" IS NULL OR ("postedAt" IS NOT NULL AND "reversedOn" >= "effectiveDate"))
);

CREATE FUNCTION stockerp_retain_posted_funds() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."postedAt" IS NULL THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' OR OLD."reversedOn" IS NOT NULL
    OR (to_jsonb(OLD) - ARRAY['reversedOn','reversalFinancialYearId','reversalReason','reversalHash'])
    IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['reversedOn','reversalFinancialYearId','reversalReason','reversalHash']) THEN
    RAISE EXCEPTION 'Posted funds are retained through reversal' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "TradeFunds_posted_immutable" BEFORE UPDATE OR DELETE ON "TradeFunds"
FOR EACH ROW EXECUTE FUNCTION stockerp_retain_posted_funds();

COMMIT;
