BEGIN;

CREATE UNIQUE INDEX "TradeLine_id_documentId_companyId_key" ON "TradeLine" (id, "documentId", "companyId");
CREATE TABLE "TradeFulfillment" (
  id TEXT PRIMARY KEY,
  "companyId" TEXT NOT NULL,
  "orderId" TEXT NOT NULL,
  "stockDocumentId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "requestHash" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("companyId","idempotencyKey"),
  UNIQUE ("stockDocumentId","companyId"),
  UNIQUE (id,"orderId","companyId"),
  FOREIGN KEY ("orderId","companyId") REFERENCES "TradeDocument"(id,"companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  FOREIGN KEY ("stockDocumentId","companyId") REFERENCES "StockDocument"(id,"companyId") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "TradeFulfillment_companyId_orderId_idx" ON "TradeFulfillment" ("companyId","orderId");
CREATE TABLE "TradeFulfillmentLine" (
  id TEXT PRIMARY KEY,
  "companyId" TEXT NOT NULL,
  "orderId" TEXT NOT NULL,
  "fulfillmentId" TEXT NOT NULL,
  "orderLineId" TEXT NOT NULL,
  quantity DECIMAL(20,6) NOT NULL CHECK (quantity > 0),
  FOREIGN KEY ("orderLineId","orderId","companyId") REFERENCES "TradeLine"(id,"documentId","companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  FOREIGN KEY ("fulfillmentId","orderId","companyId") REFERENCES "TradeFulfillment"(id,"orderId","companyId") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "TradeFulfillmentLine_companyId_orderLineId_idx" ON "TradeFulfillmentLine" ("companyId","orderLineId");

CREATE FUNCTION stockerp_retain_fulfillment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Commercial fulfillment history is retained through stock reversal' USING ERRCODE = '55000';
END;
$$;
CREATE TRIGGER "TradeFulfillment_immutable" BEFORE UPDATE OR DELETE ON "TradeFulfillment"
FOR EACH ROW EXECUTE FUNCTION stockerp_retain_fulfillment();
CREATE TRIGGER "TradeFulfillmentLine_immutable" BEFORE UPDATE OR DELETE ON "TradeFulfillmentLine"
FOR EACH ROW EXECUTE FUNCTION stockerp_retain_fulfillment();
CREATE FUNCTION stockerp_check_fulfillment() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE source "TradeDocument"%ROWTYPE; stock "StockDocument"%ROWTYPE;
BEGIN
  SELECT * INTO source FROM "TradeDocument" WHERE id = NEW."orderId" AND "companyId" = NEW."companyId";
  SELECT * INTO stock FROM "StockDocument" WHERE id = NEW."stockDocumentId" AND "companyId" = NEW."companyId";
  IF source.status IS DISTINCT FROM 'APPROVED' OR stock.status IS DISTINCT FROM 'POSTED'
    OR stock."referenceId" IS DISTINCT FROM NEW.id
    OR stock.type::text IS DISTINCT FROM (CASE source.kind
      WHEN 'SALES_ORDER' THEN 'ISSUE' WHEN 'PURCHASE_ORDER' THEN 'RECEIPT' ELSE NULL END)
    OR NOT EXISTS (SELECT 1 FROM "TradeFulfillmentLine" WHERE "fulfillmentId" = NEW.id AND "companyId" = NEW."companyId")
    OR EXISTS (
      WITH fulfilled AS (
        SELECT l."itemId", sum(f.quantity) AS amount
        FROM "TradeFulfillmentLine" f JOIN "TradeLine" l ON l.id = f."orderLineId" AND l."companyId" = f."companyId"
        WHERE f."fulfillmentId" = NEW.id AND f."companyId" = NEW."companyId" GROUP BY l."itemId"
      ), posted AS (
        SELECT "itemId", sum(abs("signedBaseQuantity")) AS amount FROM "StockLedgerEntry"
        WHERE "documentId" = NEW."stockDocumentId" AND "companyId" = NEW."companyId" GROUP BY "itemId"
      )
      SELECT 1 FROM fulfilled FULL JOIN posted USING ("itemId") WHERE fulfilled.amount IS DISTINCT FROM posted.amount
    )
  THEN RAISE EXCEPTION 'Fulfillment does not match its approved order and stock ledger' USING ERRCODE = '23514'; END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "TradeFulfillment_complete" AFTER INSERT ON "TradeFulfillment"
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION stockerp_check_fulfillment();

COMMIT;
