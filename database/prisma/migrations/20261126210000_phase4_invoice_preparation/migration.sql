BEGIN;

-- CreateEnum
CREATE TYPE "TradePriceBasis" AS ENUM ('TAX_INCLUSIVE', 'TAX_EXCLUSIVE');

-- CreateTable
CREATE TABLE "TradeInvoice" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "fulfillmentId" TEXT NOT NULL,
    "financialYearId" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "supplierInvoiceNumber" TEXT,
    "status" "TradeStatus" NOT NULL DEFAULT 'DRAFT',
    "effectiveDate" DATE NOT NULL,
    "dueDate" DATE NOT NULL,
    "currency" TEXT NOT NULL,
    "priceBasis" "TradePriceBasis" NOT NULL,
    "pricedTotal" DECIMAL(20,2) NOT NULL,
    "discountTotal" DECIMAL(20,2) NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TradeInvoice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TradeInvoiceLine" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "sourceLineId" TEXT NOT NULL,
    "quantity" DECIMAL(20,6) NOT NULL,
    "unitPrice" DECIMAL(20,8) NOT NULL,
    "discount" DECIMAL(20,2) NOT NULL,
    "pricedAmount" DECIMAL(20,2) NOT NULL,

    CONSTRAINT "TradeInvoiceLine_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TradeInvoice_companyId_fulfillmentId_idx" ON "TradeInvoice"("companyId", "fulfillmentId");

-- CreateIndex
CREATE UNIQUE INDEX "TradeInvoice_id_companyId_key" ON "TradeInvoice"("id", "companyId");

-- CreateIndex
CREATE UNIQUE INDEX "TradeInvoice_companyId_idempotencyKey_key" ON "TradeInvoice"("companyId", "idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "TradeInvoice_companyId_number_key" ON "TradeInvoice"("companyId", "number");

-- CreateIndex
CREATE UNIQUE INDEX "TradeInvoiceLine_companyId_invoiceId_sourceLineId_key" ON "TradeInvoiceLine"("companyId", "invoiceId", "sourceLineId");

-- AddForeignKey
ALTER TABLE "TradeInvoice" ADD CONSTRAINT "TradeInvoice_fulfillmentId_companyId_fkey" FOREIGN KEY ("fulfillmentId", "companyId") REFERENCES "TradeFulfillment"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TradeInvoice" ADD CONSTRAINT "TradeInvoice_financialYearId_companyId_fkey" FOREIGN KEY ("financialYearId", "companyId") REFERENCES "FinancialYear"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TradeInvoiceLine" ADD CONSTRAINT "TradeInvoiceLine_invoiceId_companyId_fkey" FOREIGN KEY ("invoiceId", "companyId") REFERENCES "TradeInvoice"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TradeInvoiceLine" ADD CONSTRAINT "TradeInvoiceLine_sourceLineId_companyId_fkey" FOREIGN KEY ("sourceLineId", "companyId") REFERENCES "StockDocumentLine"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "TradeInvoice" ADD CONSTRAINT "TradeInvoice_draft_amounts"
  CHECK ("dueDate" >= "effectiveDate" AND "pricedTotal" >= 0 AND "discountTotal" >= 0);
ALTER TABLE "TradeInvoiceLine" ADD CONSTRAINT "TradeInvoiceLine_draft_amounts"
  CHECK (quantity > 0 AND "unitPrice" >= 0 AND discount >= 0 AND "pricedAmount" >= 0
    AND "pricedAmount" = round(quantity * "unitPrice", 2) - discount);

COMMIT;
