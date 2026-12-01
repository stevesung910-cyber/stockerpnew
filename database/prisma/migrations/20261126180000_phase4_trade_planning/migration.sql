BEGIN;

CREATE TYPE "TradeKind" AS ENUM ('SALES_ENQUIRY','SALES_QUOTATION','SALES_ORDER','PURCHASE_INDENT','PURCHASE_ENQUIRY','PURCHASE_ORDER');
CREATE TYPE "TradeStatus" AS ENUM ('DRAFT','SUBMITTED','APPROVED','CANCELLED');

CREATE TABLE "TradeDocument" (
  id TEXT PRIMARY KEY,
  "companyId" TEXT NOT NULL REFERENCES "Company"(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  kind "TradeKind" NOT NULL,
  status "TradeStatus" NOT NULL DEFAULT 'DRAFT',
  number TEXT NOT NULL,
  "effectiveDate" DATE NOT NULL,
  currency TEXT NOT NULL,
  "customerId" TEXT,
  "supplierId" TEXT,
  "sourceId" TEXT,
  remarks TEXT,
  total DECIMAL(20,2) NOT NULL CHECK (total >= 0),
  "createdBy" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "TradeDocument_id_companyId_key" UNIQUE(id,"companyId"),
  CONSTRAINT "TradeDocument_companyId_number_key" UNIQUE("companyId",number),
  FOREIGN KEY ("customerId","companyId") REFERENCES "Customer"(id,"companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  FOREIGN KEY ("supplierId","companyId") REFERENCES "Supplier"(id,"companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  FOREIGN KEY ("sourceId","companyId") REFERENCES "TradeDocument"(id,"companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CHECK (CASE WHEN kind IN ('SALES_ENQUIRY','SALES_QUOTATION','SALES_ORDER')
    THEN "customerId" IS NOT NULL AND "supplierId" IS NULL
    WHEN kind = 'PURCHASE_INDENT' THEN "customerId" IS NULL AND "supplierId" IS NULL
    ELSE "customerId" IS NULL AND "supplierId" IS NOT NULL END)
);
CREATE INDEX "TradeDocument_companyId_kind_createdAt_idx" ON "TradeDocument"("companyId",kind,"createdAt");

CREATE TABLE "TradeLine" (
  id TEXT PRIMARY KEY,
  "companyId" TEXT NOT NULL,
  "documentId" TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position > 0),
  "itemId" TEXT NOT NULL,
  quantity DECIMAL(20,6) NOT NULL CHECK (quantity > 0),
  "unitPrice" DECIMAL(20,8) NOT NULL CHECK ("unitPrice" >= 0),
  amount DECIMAL(20,2) NOT NULL CHECK (amount = round(quantity * "unitPrice",2)),
  CONSTRAINT "TradeLine_companyId_documentId_position_key" UNIQUE("companyId","documentId",position),
  FOREIGN KEY ("documentId","companyId") REFERENCES "TradeDocument"(id,"companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  FOREIGN KEY ("itemId","companyId") REFERENCES "Item"(id,"companyId") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE FUNCTION stockerp_guard_trade_document() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Commercial documents are retained' USING ERRCODE = '55000'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status = 'DRAFT' THEN RETURN NEW; END IF;
  ELSIF (to_jsonb(NEW) - 'status') = (to_jsonb(OLD) - 'status') AND (
    (OLD.status = 'DRAFT' AND NEW.status IN ('SUBMITTED','CANCELLED')) OR
    (OLD.status = 'SUBMITTED' AND NEW.status IN ('APPROVED','CANCELLED'))
  ) THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'Invalid commercial document transition' USING ERRCODE = '23514';
END;
$$;
CREATE TRIGGER "TradeDocument_lifecycle" BEFORE INSERT OR UPDATE OR DELETE ON "TradeDocument"
FOR EACH ROW EXECUTE FUNCTION stockerp_guard_trade_document();

CREATE FUNCTION stockerp_guard_trade_line() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' AND EXISTS (
    SELECT 1 FROM "TradeDocument" WHERE id = NEW."documentId" AND "companyId" = NEW."companyId" AND status = 'DRAFT'
  ) THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'Commercial lines are retained' USING ERRCODE = '55000';
END;
$$;
CREATE TRIGGER "TradeLine_lifecycle" BEFORE INSERT OR UPDATE OR DELETE ON "TradeLine"
FOR EACH ROW EXECUTE FUNCTION stockerp_guard_trade_line();

CREATE FUNCTION stockerp_check_trade_total() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE expected numeric;
BEGIN
  SELECT sum(amount) INTO expected FROM "TradeLine" WHERE "companyId" = NEW."companyId" AND "documentId" = NEW.id;
  IF expected IS DISTINCT FROM NEW.total THEN
    RAISE EXCEPTION 'Commercial total must match the lines' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "TradeDocument_total" AFTER INSERT OR UPDATE ON "TradeDocument"
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION stockerp_check_trade_total();

CREATE FUNCTION stockerp_check_trade_line_total() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE expected numeric; actual numeric;
BEGIN
  SELECT total INTO expected FROM "TradeDocument" WHERE id = NEW."documentId" AND "companyId" = NEW."companyId";
  SELECT sum(amount) INTO actual FROM "TradeLine" WHERE "documentId" = NEW."documentId" AND "companyId" = NEW."companyId";
  IF expected IS DISTINCT FROM actual THEN
    RAISE EXCEPTION 'Commercial total must match the lines' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "TradeLine_total" AFTER INSERT ON "TradeLine"
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION stockerp_check_trade_line_total();

COMMIT;
