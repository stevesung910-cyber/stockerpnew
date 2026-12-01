BEGIN;

-- CreateTable
CREATE TABLE "TradeReturn" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "fulfillmentId" TEXT NOT NULL,
    "stockDocumentId" TEXT,
    "number" TEXT NOT NULL,
    "status" "TradeStatus" NOT NULL DEFAULT 'DRAFT',
    "effectiveDate" DATE NOT NULL,
    "financialYearId" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TradeReturn_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TradeReturnLine" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "returnId" TEXT NOT NULL,
    "sourceLineId" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "quantity" DECIMAL(20,6) NOT NULL,

    CONSTRAINT "TradeReturnLine_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TradeReturn_companyId_fulfillmentId_idx" ON "TradeReturn"("companyId", "fulfillmentId");

-- CreateIndex
CREATE UNIQUE INDEX "TradeReturn_id_companyId_key" ON "TradeReturn"("id", "companyId");

-- CreateIndex
CREATE UNIQUE INDEX "TradeReturn_companyId_idempotencyKey_key" ON "TradeReturn"("companyId", "idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "TradeReturn_companyId_number_key" ON "TradeReturn"("companyId", "number");

-- CreateIndex
CREATE UNIQUE INDEX "TradeReturn_stockDocumentId_companyId_key" ON "TradeReturn"("stockDocumentId", "companyId");

-- CreateIndex
CREATE INDEX "TradeReturnLine_companyId_sourceLineId_idx" ON "TradeReturnLine"("companyId", "sourceLineId");

-- CreateIndex
CREATE UNIQUE INDEX "TradeReturnLine_companyId_returnId_sourceLineId_key" ON "TradeReturnLine"("companyId", "returnId", "sourceLineId");

-- CreateIndex
CREATE UNIQUE INDEX "TradeFulfillment_id_companyId_key" ON "TradeFulfillment"("id", "companyId");

-- AddForeignKey
ALTER TABLE "TradeReturn" ADD CONSTRAINT "TradeReturn_fulfillmentId_companyId_fkey" FOREIGN KEY ("fulfillmentId", "companyId") REFERENCES "TradeFulfillment"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TradeReturn" ADD CONSTRAINT "TradeReturn_stockDocumentId_companyId_fkey" FOREIGN KEY ("stockDocumentId", "companyId") REFERENCES "StockDocument"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TradeReturn" ADD CONSTRAINT "TradeReturn_financialYearId_companyId_fkey" FOREIGN KEY ("financialYearId", "companyId") REFERENCES "FinancialYear"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TradeReturnLine" ADD CONSTRAINT "TradeReturnLine_returnId_companyId_fkey" FOREIGN KEY ("returnId", "companyId") REFERENCES "TradeReturn"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TradeReturnLine" ADD CONSTRAINT "TradeReturnLine_sourceLineId_companyId_fkey" FOREIGN KEY ("sourceLineId", "companyId") REFERENCES "StockDocumentLine"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TradeReturnLine" ADD CONSTRAINT "TradeReturnLine_locationId_companyId_fkey" FOREIGN KEY ("locationId", "companyId") REFERENCES "WarehouseLocation"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "TradeReturnLine" ADD CONSTRAINT "TradeReturnLine_positive" CHECK (quantity > 0);
ALTER TABLE "TradeReturn" ADD CONSTRAINT "TradeReturn_approved_stock" CHECK ("stockDocumentId" IS NULL OR status = 'APPROVED');

CREATE FUNCTION stockerp_check_trade_return_post() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."stockDocumentId" IS NOT NULL THEN
    RAISE EXCEPTION 'Posted return is immutable' USING ERRCODE = '55000';
  END IF;
  IF NEW."stockDocumentId" IS NULL THEN RETURN NEW; END IF;

  IF NOT EXISTS (
    SELECT 1 FROM "TradeFulfillment" f
    JOIN "TradeDocument" o ON (o.id, o."companyId") = (f."orderId", f."companyId")
    JOIN "StockDocument" source ON (source.id, source."companyId") = (f."stockDocumentId", f."companyId")
    JOIN "StockDocument" movement ON (movement.id, movement."companyId") = (NEW."stockDocumentId", NEW."companyId")
    WHERE (f.id, f."companyId") = (NEW."fulfillmentId", NEW."companyId")
      AND source.status = 'POSTED' AND movement.status = 'POSTED'
      AND source."effectiveDate" <= NEW."effectiveDate" AND movement."effectiveDate" = NEW."effectiveDate"
      AND movement."financialYearId" = NEW."financialYearId" AND movement."referenceId" = NEW.id
      AND ((o.kind = 'SALES_ORDER' AND movement.type = 'RECEIPT' AND movement."referenceType" = 'SALES_RETURN')
        OR (o.kind = 'PURCHASE_ORDER' AND movement.type = 'ISSUE' AND movement."referenceType" = 'PURCHASE_RETURN'))
      AND EXISTS (SELECT 1 FROM "TradeReturnLine" r WHERE (r."returnId", r."companyId") = (NEW.id, NEW."companyId"))
      AND NOT EXISTS (
        SELECT 1 FROM "TradeReturnLine" r JOIN "StockDocumentLine" l ON (l.id, l."companyId") = (r."sourceLineId", r."companyId")
        WHERE (r."returnId", r."companyId") = (NEW.id, NEW."companyId")
          AND (l."documentId" <> source.id OR r.quantity + COALESCE((
            SELECT sum(p.quantity) FROM "TradeReturnLine" p
            JOIN "TradeReturn" d ON (d.id, d."companyId") = (p."returnId", p."companyId")
            JOIN "StockDocument" s ON (s.id, s."companyId") = (d."stockDocumentId", d."companyId")
            WHERE (p."companyId", p."sourceLineId") = (r."companyId", r."sourceLineId") AND s.status = 'POSTED'
          ), 0) > l."baseQuantity")
      )
  ) THEN RAISE EXCEPTION 'Return does not match its fulfillment and stock movement' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "TradeReturn_posting" BEFORE UPDATE ON "TradeReturn"
FOR EACH ROW EXECUTE FUNCTION stockerp_check_trade_return_post();

CREATE TRIGGER "TradeReturnLine_immutable" BEFORE UPDATE OR DELETE ON "TradeReturnLine"
FOR EACH ROW EXECUTE FUNCTION stockerp_retain_fulfillment();

COMMIT;
