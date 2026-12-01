import { randomUUID } from "node:crypto";
import { postSourceStockDocument } from "../inventory/inventory.routes";
import { stockRequestHash } from "../inventory/stock-idempotency";
import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { Prisma, TradeFundsKind, TradeKind, TradeStatus } from "../../database/generated";
import { prisma } from "../../database/prisma";
import { stockCompanyTransaction } from "../../database/stock-company-transaction";
import { requireAuth, requireCompany } from "../auth/auth.middleware";
import { assertActiveCompanyPermission } from "../companies/role-authorization";
import { auditContext, writeAuditEvent } from "../audit/audit.service";

export const tradeRouter = Router();
tradeRouter.use(requireAuth, requireCompany);

const kind = z.nativeEnum(TradeKind);
const identifier = z.string().trim().min(1).max(100);
const createInput = z.object({
  effectiveDate: z.string().date().transform(value => new Date(value + "T00:00:00Z")),
  partyId: identifier.optional(),
  sourceId: identifier.optional(),
  remarks: z.string().trim().max(1000).optional(),
  lines: z.array(z.object({
    itemId: identifier,
    quantity: z.string().regex(/^\d{1,10}(\.\d{1,6})?$/),
    unitPrice: z.string().regex(/^\d{1,10}(\.\d{1,8})?$/)
  })).min(1).max(200)
}).strict();
const allowedSources: Record<TradeKind, TradeKind[]> = {
  SALES_ENQUIRY: [],
  SALES_QUOTATION: ["SALES_ENQUIRY", "SALES_QUOTATION"],
  SALES_ORDER: ["SALES_QUOTATION"],
  PURCHASE_INDENT: [],
  PURCHASE_ENQUIRY: ["PURCHASE_INDENT"],
  PURCHASE_ORDER: ["PURCHASE_ENQUIRY", "PURCHASE_INDENT"]
};
const decimal = Prisma.Decimal.clone({ precision: 48 });
const fail = (message: string, status = 400) => Object.assign(new Error(message), { status, code: "TRADE_VALIDATION" });
const moduleFor = (value: TradeKind | TradeFundsKind) => /^(SALES|CUSTOMER)_/.test(value) ? "sales" : "purchase";
const handle = (handler: RequestHandler): RequestHandler => (req, res, next) =>
  Promise.resolve().then(() => handler(req, res, next)).catch(next);
const include = {
  lines: { orderBy: { position: "asc" }, include: { item: { select: { name: true, batchTracked: true, serialTracked: true } } } },
  customer: { select: { name: true, code: true } }, supplier: { select: { name: true, code: true } }
} as const;

tradeRouter.get("/:kind", handle(async (req, res) => {
  const type = kind.parse(req.params.kind);
  const { companyId, userId } = req.auth!;
  const query = z.object({
    page: z.coerce.number().int().min(1).max(100000).default(1),
    search: z.string().trim().max(100).optional()
  }).parse(req.query);
  const [rows, total] = await prisma.$transaction(async tx => {
    await assertActiveCompanyPermission(tx, userId, companyId!, moduleFor(type) + ".view");
    const where = { companyId: companyId!, kind: type, number: query.search ? { contains: query.search, mode: "insensitive" as const } : undefined };
    return Promise.all([
      tx.tradeDocument.findMany({ where, include, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 25, skip: (query.page - 1) * 25 }),
      tx.tradeDocument.count({ where })
    ]);
  }, { isolationLevel: "RepeatableRead" });
  res.json({ data: { rows, total } });
}));

tradeRouter.get("/:kind/options", handle(async (req, res) => {
  const type = kind.parse(req.params.kind);
  const { companyId, userId } = req.auth!;
  const query = z.object({ item: z.string().trim().max(100).optional(), party: z.string().trim().max(100).optional() }).parse(req.query);
  const data = await prisma.$transaction(async tx => {
    await assertActiveCompanyPermission(tx, userId, companyId!, moduleFor(type) + ".create");
    const lookup = (search?: string) => ({
      companyId: companyId!, active: true, OR: search ? [
        { name: { contains: search, mode: "insensitive" as const } },
        { code: { contains: search, mode: "insensitive" as const } }
      ] : undefined
    });
    const master = { select: { id: true, code: true, name: true }, take: 100, orderBy: [{ name: "asc" }, { id: "asc" }] } as const;
    const [items, parties] = await Promise.all([
      tx.item.findMany({ where: lookup(query.item), ...master, orderBy: [...master.orderBy] }),
      type === "PURCHASE_INDENT" ? [] : moduleFor(type) === "sales"
        ? tx.customer.findMany({ where: lookup(query.party), ...master, orderBy: [...master.orderBy] })
        : tx.supplier.findMany({ where: lookup(query.party), ...master, orderBy: [...master.orderBy] })
    ]);
    return { items, parties };
  }, { isolationLevel: "RepeatableRead" });
  res.json({ data });
}));

async function tradeWrite<T>(req: Parameters<RequestHandler>[0], type: TradeKind | TradeFundsKind, action: string,
  work: (tx: Prisma.TransactionClient, companyId: string, userId: string) => Promise<T>) {
  const { companyId, userId, sessionId } = req.auth!;
  if (!companyId || req.header("X-Trade-Company") !== companyId) throw fail("Select the company that started this operation.", 409);
  return stockCompanyTransaction(companyId, async tx => {
    const session = await tx.authSession.findFirst({
      where: { id: sessionId, userId, activeCompanyId: companyId, revokedAt: null, expiresAt: { gt: new Date() } }, select: { id: true }
    });
    if (!session) throw fail("The active company or session changed.", 409);
    await assertActiveCompanyPermission(tx, userId, companyId, moduleFor(type) + "." + action);
    return work(tx, companyId, userId);
  });
}

tradeRouter.post("/:kind", handle(async (req, res) => {
  const type = kind.parse(req.params.kind);
  const input = createInput.parse(req.body);
  const sales = moduleFor(type) === "sales";
  const document = await tradeWrite(req, type, "create", async (tx, companyId, userId) => {
    if ((type === "PURCHASE_INDENT") === Boolean(input.partyId)) throw fail("Select the appropriate party for this document.");
    const partyScope = { id: input.partyId, companyId, active: true };
    const party = input.partyId && (sales ? await tx.customer.findFirst({ where: partyScope }) : await tx.supplier.findFirst({ where: partyScope }));
    if (input.partyId && !party) throw fail("Active party was not found in this company.", 404);
    const company = await tx.company.findUniqueOrThrow({ where: { id: companyId }, select: { currency: true } });
    if (input.sourceId) {
      const source = await tx.tradeDocument.findFirst({
        where: { id: input.sourceId, companyId, kind: { in: allowedSources[type] }, status: "APPROVED" }
      });
      if (!source || source.currency !== company.currency || source.effectiveDate > input.effectiveDate ||
        (source.customerId ?? source.supplierId ?? input.partyId) !== input.partyId) {
        throw fail("Select an approved compatible source for this party, currency and date.", 409);
      }
    }
    const itemIds = [...new Set(input.lines.map(line => line.itemId))];
    if (await tx.item.count({ where: { companyId, active: true, id: { in: itemIds } } }) !== itemIds.length)
      throw fail("All items must be active in this company.");
    let total = new decimal(0);
    const lines = input.lines.map((line, index) => {
      const quantity = new decimal(line.quantity);
      const unitPrice = new decimal(line.unitPrice);
      if (!quantity.gt(0)) throw fail("Line quantity must be positive.");
      const amount = quantity.times(unitPrice).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
      total = total.plus(amount);
      return { ...line, position: index + 1, amount: amount.toFixed(2) };
    });
    if (total.gte("1000000000000000000")) throw fail("Document total exceeds supported precision.");
    const sequence = await tx.documentSequence.upsert({
      where: { companyId_type: { companyId, type } },
      create: { companyId, type, nextValue: 2n }, update: { nextValue: { increment: 1 } }
    });
    const row = await tx.tradeDocument.create({
      data: { companyId, kind: type, number: type + "-" + (sequence.nextValue - 1n).toString().padStart(6, "0"),
        currency: company.currency, effectiveDate: input.effectiveDate, remarks: input.remarks, sourceId: input.sourceId,
        customerId: sales ? input.partyId : undefined, supplierId: sales ? undefined : input.partyId,
        total: total.toFixed(2), createdBy: userId, lines: { createMany: { data: lines } } },
      include
    });
    await writeAuditEvent(tx, { ...auditContext(req), companyId, actorUserId: userId, action: "trade.document_created",
      targetType: "TradeDocument", targetId: row.id, outcome: "SUCCESS" });
    return row;
  });
  res.status(201).json({ data: { document } });
}));

const fulfillmentInput = z.object({
  financialYearId: identifier,
  effectiveDate: z.string().date().transform(value => new Date(value + "T00:00:00Z")),
  lines: z.array(z.object({
    orderLineId: identifier,
    locationId: identifier,
    quantity: z.string().regex(/^\d{1,10}(\.\d{1,6})?$/),
    batchNumber: z.string().trim().min(1).max(200).optional(),
    serialNumber: z.string().trim().min(1).max(200).optional(),
    manufacturedOn: z.string().date().optional(),
    expiresOn: z.string().date().optional()
  }).strict()).min(1).max(200)
}).strict();

tradeRouter.get("/:kind/:id/fulfillments", handle(async (req, res) => {
  const type = kind.parse(req.params.kind);
  const id = identifier.parse(req.params.id);
  const { companyId, userId } = req.auth!;
  const order = await prisma.$transaction(async tx => {
    await assertActiveCompanyPermission(tx, userId, companyId!, moduleFor(type) + ".view");
    const row = await tx.tradeDocument.findFirst({
      where: { companyId: companyId!, id, kind: type },
      include: { ...include, fulfillments: {
        orderBy: { createdAt: "asc" }, include: {
          lines: true, stockDocument: { select: { status: true, documentNumber: true, effectiveDate: true, lines: { orderBy: { lineNumber: "asc" },
            select: { id: true, itemId: true, locationId: true, baseQuantity: true, batchNumber: true, serialNumber: true } } } }
        }
      } }
    });
    if (!row) throw fail("Commercial order was not found.", 404);
    return row;
  }, { isolationLevel: "RepeatableRead" });
  res.json({ data: { order } });
}));

tradeRouter.post("/:kind/:id/fulfill", handle(async (req, res) => {
  const type = z.enum(["SALES_ORDER", "PURCHASE_ORDER"]).parse(req.params.kind);
  const id = identifier.parse(req.params.id);
  const key = z.string().min(8).max(128).parse(req.header("Idempotency-Key"));
  const input = fulfillmentInput.parse(req.body);
  const hash = stockRequestHash({ type, id, input });
  const sales = type === "SALES_ORDER";

  const fulfillment = await tradeWrite(req, type, "approve", async (tx, companyId, userId) => {
    const membership = await assertActiveCompanyPermission(tx, userId, companyId, "inventory.approve");
    if (!membership.role.permissions.some(link => link.permission.key === (sales ? "inventory.issue" : "inventory.receive")))
      throw fail("The corresponding inventory movement permission is required.", 403);
    const prior = await tx.tradeFulfillment.findUnique({
      where: { companyId_idempotencyKey: { companyId, idempotencyKey: key } }, include: { lines: true }
    });
    if (prior) {
      if (prior.requestHash !== hash) throw fail("This idempotency key belongs to a different fulfillment request.", 409);
      return prior;
    }
    const order = await tx.tradeDocument.findFirst({
      where: { id, companyId, kind: type, status: "APPROVED" },
      include: { lines: true, company: { select: { currency: true } }, customer: { select: { active: true } }, supplier: { select: { active: true } } }
    });
    if (!order) throw fail("Approved order was not found.", 404);
    if (order.currency !== order.company.currency) throw fail("The order currency differs from the company currency.", 409);
    if (!(sales ? order.customer?.active : order.supplier?.active)) throw fail("The order party is inactive.", 409);
    if (order.effectiveDate > input.effectiveDate) throw fail("Fulfillment cannot precede the order.");
    const previous = await tx.tradeFulfillmentLine.groupBy({
      by: ["orderLineId"], where: { companyId, orderId: id, fulfillment: { stockDocument: { status: "POSTED" } } },
      _sum: { quantity: true }
    });
    const used = new Map(previous.map(row => [row.orderLineId, new decimal(row._sum.quantity ?? 0)]));
    const byId = new Map(order.lines.map(line => [line.id, line]));
    const lines = input.lines.map(({ orderLineId, ...line }) => {
      const source = byId.get(orderLineId);
      if (!source) throw fail("Each fulfillment line must reference a line on this order.");
      const quantity = new decimal(line.quantity);
      const next = (used.get(orderLineId) ?? new decimal(0)).plus(quantity);
      if (!quantity.gt(0) || next.gt(source.quantity)) throw fail("Fulfillment exceeds the remaining order line quantity.", 409);
      used.set(orderLineId, next);
      return { ...line, itemId: source.itemId, unitCost: sales ? undefined : source.unitPrice.toFixed(8) };
    });
    const fulfillmentId = randomUUID();
    const audit = { ...auditContext(req), actorUserId: userId, companyId };
    const stockDocumentId = await postSourceStockDocument(tx, audit, {
      type: sales ? "ISSUE" : "RECEIPT", movementKind: sales ? "SALES_DELIVERY" : "PURCHASE_RECEIPT",
      effectiveDate: input.effectiveDate, financialYearId: input.financialYearId,
      referenceType: sales ? "SALES_DELIVERY" : "PURCHASE_GRN", referenceId: fulfillmentId, referenceNumber: order.number, lines
    });
    const row = await tx.tradeFulfillment.create({
      data: { id: fulfillmentId, companyId, orderId: id, stockDocumentId, idempotencyKey: key, requestHash: hash,
        lines: { createMany: { data: input.lines.map(line => ({ orderLineId: line.orderLineId, quantity: line.quantity })) } } },
      include: { lines: true }
    });
    await writeAuditEvent(tx, { ...audit, action: sales ? "trade.delivery_posted" : "trade.grn_posted",
      targetType: "TradeFulfillment", targetId: row.id, outcome: "SUCCESS", metadata: { orderId: id, stockDocumentId } });
    return row;
  });
  res.status(201).json({ data: { fulfillment } });
}));

const returnPath = "/:kind/:id/fulfillments/:fulfillmentId";
const orderKind = z.enum(["SALES_ORDER", "PURCHASE_ORDER"]);
const returnInput = fulfillmentInput.pick({ financialYearId: true, effectiveDate: true }).extend({
  lines: z.array(z.object({
    sourceLineId: identifier,
    locationId: identifier,
    quantity: fulfillmentInput.shape.lines.element.shape.quantity
  }).strict()).min(1).max(200)
});

async function getFulfillment(tx: Prisma.TransactionClient, companyId: string, orderId: string, fulfillmentId: string, type: TradeKind) {
  const source = await tx.tradeFulfillment.findFirst({
    where: { id: fulfillmentId, companyId, orderId, order: { kind: type } },
    include: {
      stockDocument: { include: { lines: { orderBy: { lineNumber: "asc" }, include: { ledgerEntries: true,
        item: { select: { code: true, name: true, baseUnit: { select: { code: true } } } } } } } },
      order: { include: { customer: true, supplier: true, company: { select: { name: true, gstin: true, state: true,
        addressLine1: true, addressLine2: true, city: true, pinCode: true } } } }
    }
  });
  if (!source) throw fail("Fulfillment was not found.", 404);
  return source;
}

tradeRouter.get(returnPath + "/:form(delivery-note|delivery-challan)", handle(async (req, res) => {
  const type = z.literal("SALES_ORDER").parse(req.params.kind);
  const { companyId, userId } = req.auth!;
  const document = await prisma.$transaction(async tx => {
    await assertActiveCompanyPermission(tx, userId, companyId!, "sales.view");
    const { order, stockDocument } = await getFulfillment(tx, companyId!, identifier.parse(req.params.id),
      identifier.parse(req.params.fulfillmentId), type);
    return { type: req.params.form, number: stockDocument.documentNumber, orderNumber: order.number,
      effectiveDate: stockDocument.effectiveDate, status: stockDocument.status, company: order.company,
      customer: order.customer && { code: order.customer.code, name: order.customer.name, gstin: order.customer.gstin,
        state: order.customer.state, address: order.customer.address },
      lines: stockDocument.lines.map(line => ({ itemCode: line.item.code, itemName: line.item.name,
        unit: line.item.baseUnit.code, quantity: line.baseQuantity, batchNumber: line.batchNumber, serialNumber: line.serialNumber })) };
  }, { isolationLevel: "RepeatableRead" });
  res.setHeader("Cache-Control", "private, no-store");
  if (req.query.format === "html") {
    const escape = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, character =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
    const title = document.type === "delivery-note" ? "Delivery note" : "Delivery challan";
    const rows = document.lines.map(line => "<tr>" + [
      line.itemCode, line.itemName, line.quantity, line.unit, line.batchNumber, line.serialNumber
    ].map(value => "<td>" + escape(value) + "</td>").join("") + "</tr>").join("");
    res.type("html").send(`<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title>
      <h1>${title}</h1><p>${escape(document.number)} · ${escape(document.effectiveDate.toISOString().slice(0, 10))} · ${escape(document.status)}</p>
      <p>Sales order ${escape(document.orderNumber)}</p><p>From ${escape(document.company.name)} · ${escape(document.company.gstin)}</p>
      <p>To ${escape(document.customer?.name)} · ${escape(document.customer?.gstin)}</p>
      <table><thead><tr><th>Item code</th><th>Item</th><th>Quantity</th><th>Unit</th><th>Batch</th><th>Serial</th></tr></thead>
      <tbody>${rows}</tbody></table></html>`);
    return;
  }
  res.json({ data: { document } });
}));

const returnInclude = {
  lines: { orderBy: { sourceLineId: "asc" } },
  stockDocument: { select: { id: true, status: true, documentNumber: true, reversals: { select: { id: true, effectiveDate: true } } } }
} as const;

tradeRouter.get(returnPath + "/returns", handle(async (req, res) => {
  const type = orderKind.parse(req.params.kind);
  const { companyId, userId } = req.auth!;
  const page = z.coerce.number().int().min(1).max(100000).default(1).parse(req.query.page);
  const data = await prisma.$transaction(async tx => {
    await assertActiveCompanyPermission(tx, userId, companyId!, moduleFor(type) + ".view");
    const { id } = await getFulfillment(tx, companyId!, identifier.parse(req.params.id), identifier.parse(req.params.fulfillmentId), type);
    return tx.tradeReturn.findMany({ where: { companyId, fulfillmentId: id }, include: returnInclude,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 25, skip: (page - 1) * 25 });
  }, { isolationLevel: "RepeatableRead" });
  res.json({ data: { returns: data } });
}));

tradeRouter.post(returnPath + "/returns", handle(async (req, res) => {
  const type = orderKind.parse(req.params.kind);
  const orderId = identifier.parse(req.params.id);
  const fulfillmentId = identifier.parse(req.params.fulfillmentId);
  const input = returnInput.parse(req.body);
  const key = z.string().min(8).max(128).parse(req.header("Idempotency-Key"));
  const requestHash = stockRequestHash({ type, orderId, fulfillmentId, input });
  const document = await tradeWrite(req, type, "create", async (tx, companyId, userId) => {
    const prior = await tx.tradeReturn.findUnique({
      where: { companyId_idempotencyKey: { companyId, idempotencyKey: key } }, include: returnInclude
    });
    if (prior) {
      if (prior.requestHash !== requestHash) throw fail("This idempotency key belongs to another return request.", 409);
      return prior;
    }
    const source = await getFulfillment(tx, companyId, orderId, fulfillmentId, type);
    if (source.stockDocument.status !== "POSTED" || input.effectiveDate < source.stockDocument.effectiveDate)
      throw fail("A posted fulfillment on or before the return date is required.", 409);
    const year = await tx.financialYear.findFirst({ where: { companyId, id: input.financialYearId, status: "OPEN",
      startDate: { lte: input.effectiveDate }, endDate: { gte: input.effectiveDate } } });
    if (!year) throw fail("An open financial year containing the effective date is required.", 409);
    const sourceLines = new Map(source.stockDocument.lines.map(line => [line.id, line]));
    if (new Set(input.lines.map(line => line.sourceLineId)).size !== input.lines.length)
      throw fail("Each source line can occur once in a return.");
    for (const line of input.lines) {
      const original = sourceLines.get(line.sourceLineId);
      const quantity = new decimal(line.quantity);
      if (!original || !quantity.gt(0) || quantity.gt(original.baseQuantity))
        throw fail("Return quantities must reference this fulfillment and fit the source line.", 409);
    }
    const locationIds = [...new Set(input.lines.map(line => line.locationId))];
    if (await tx.warehouseLocation.count({ where: { companyId, id: { in: locationIds }, active: true } }) !== locationIds.length)
      throw fail("All locations must be active in this company.");
    const sequenceType = type === "SALES_ORDER" ? "SALES_RETURN" : "PURCHASE_RETURN";
    const sequence = await tx.documentSequence.upsert({ where: { companyId_type: { companyId, type: sequenceType } },
      create: { companyId, type: sequenceType, nextValue: 2n }, update: { nextValue: { increment: 1 } } });
    const row = await tx.tradeReturn.create({ data: {
      companyId, fulfillmentId, financialYearId: year.id, effectiveDate: input.effectiveDate, createdBy: userId,
      number: sequenceType + "-" + (sequence.nextValue - 1n).toString().padStart(6, "0"),
      idempotencyKey: key, requestHash, lines: { createMany: { data: input.lines } }
    }, include: returnInclude });
    await writeAuditEvent(tx, { ...auditContext(req), companyId, actorUserId: userId, action: "trade.return_created",
      targetType: "TradeReturn", targetId: row.id, outcome: "SUCCESS" });
    return row;
  });
  res.status(201).json({ data: { document } });
}));

tradeRouter.post(returnPath + "/returns/:returnId/:action", handle(async (req, res) => {
  const type = orderKind.parse(req.params.kind);
  const sales = type === "SALES_ORDER";
  const action = z.enum(["submit", "approve", "cancel", "post"]).parse(req.params.action);
  const orderId = identifier.parse(req.params.id);
  const fulfillmentId = identifier.parse(req.params.fulfillmentId);
  const id = identifier.parse(req.params.returnId);
  const transitions = {
    submit: { permission: "edit", from: [TradeStatus.DRAFT], to: TradeStatus.SUBMITTED },
    approve: { permission: "approve", from: [TradeStatus.SUBMITTED], to: TradeStatus.APPROVED },
    cancel: { permission: "cancel", from: [TradeStatus.DRAFT, TradeStatus.SUBMITTED, TradeStatus.APPROVED], to: TradeStatus.CANCELLED },
    post: { permission: "approve", from: [TradeStatus.APPROVED], to: TradeStatus.APPROVED }
  };
  const transition = transitions[action];
  const document = await tradeWrite(req, type, transition.permission, async (tx, companyId, userId) => {
    const source = await getFulfillment(tx, companyId, orderId, fulfillmentId, type);
    const current = await tx.tradeReturn.findFirst({ where: { id, companyId, fulfillmentId }, include: returnInclude });
    if (!current) throw fail("Return was not found.", 404);
    if (action === "post") {
      await assertActiveCompanyPermission(tx, userId, companyId, "inventory.approve");
      await assertActiveCompanyPermission(tx, userId, companyId, sales ? "inventory.receive" : "inventory.issue");
      if (current.stockDocumentId) return current;
    } else if (current.status === transition.to) return current;
    if (current.stockDocumentId || !(transition.from as TradeStatus[]).includes(current.status))
      throw fail("The return cannot make that transition.", 409);

    const audit = { ...auditContext(req), companyId, actorUserId: userId };
    let stockDocumentId: string | undefined;
    if (action === "post") {
      if (source.stockDocument.status !== "POSTED") throw fail("The source fulfillment is no longer posted.", 409);
      const previous = await tx.tradeReturnLine.groupBy({
        by: ["sourceLineId"], where: { companyId, document: { fulfillmentId, stockDocument: { status: "POSTED" } } },
        _sum: { quantity: true }
      });
      const used = new Map(previous.map(row => [row.sourceLineId, new decimal(row._sum.quantity ?? 0)]));
      const originals = new Map(source.stockDocument.lines.map(line => [line.id, line]));
      const receiptValues: Prisma.Decimal[] = [];
      const lines = current.lines.map(line => {
        const original = originals.get(line.sourceLineId);
        const before = used.get(line.sourceLineId) ?? new decimal(0);
        const through = before.plus(line.quantity);
        if (!original || through.gt(original.baseQuantity)) throw fail("Return exceeds the remaining fulfillment line quantity.", 409);
        const ledger = original.ledgerEntries[0];
        if (!ledger) throw fail("Source stock ledger entry was not found.", 409);
        const cumulativeValue = (qty: Prisma.Decimal) => qty.times(ledger.signedInventoryValue.abs())
          .dividedBy(original.baseQuantity).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
        receiptValues.push(cumulativeValue(through).minus(cumulativeValue(before)));
        return { itemId: original.itemId, locationId: line.locationId, quantity: line.quantity.toFixed(6),
          batchNumber: original.batchNumber ?? undefined, serialNumber: original.serialNumber ?? undefined,
          manufacturedOn: original.manufacturedOn?.toISOString().slice(0, 10), expiresOn: original.expiresOn?.toISOString().slice(0, 10),
          unitCost: sales ? ledger.unitCost.toFixed(8) : undefined };
      });
      stockDocumentId = await postSourceStockDocument(tx, audit, {
        type: sales ? "RECEIPT" : "ISSUE", movementKind: sales ? "CUSTOMER_RETURN" : "PURCHASE_RETURN",
        effectiveDate: current.effectiveDate, financialYearId: current.financialYearId,
        referenceType: sales ? "SALES_RETURN" : "PURCHASE_RETURN", referenceId: id, referenceNumber: current.number, lines
      }, sales ? receiptValues : undefined);
    }
    const row = await tx.tradeReturn.update({ where: { id_companyId: { id, companyId } },
      data: { status: transition.to, stockDocumentId }, include: returnInclude });
    await writeAuditEvent(tx, { ...audit, action: "trade.return_" + action,
      targetType: "TradeReturn", targetId: id, outcome: "SUCCESS", metadata: { fulfillmentId, stockDocumentId } });
    return row;
  });
  res.json({ data: { document } });
}));

const invoicePath = returnPath + "/invoices";
const invoiceInput = fulfillmentInput.pick({ financialYearId: true, effectiveDate: true }).extend({
  dueDate: fulfillmentInput.shape.effectiveDate,
  supplierInvoiceNumber: identifier.optional(),
  priceBasis: z.enum(["TAX_INCLUSIVE", "TAX_EXCLUSIVE"]),
  lines: z.array(z.object({
    sourceLineId: identifier,
    quantity: fulfillmentInput.shape.lines.element.shape.quantity,
    unitPrice: createInput.shape.lines.element.shape.unitPrice,
    discount: z.string().regex(/^\d{1,18}(\.\d{1,2})?$/).default("0")
  }).strict()).min(1).max(200)
});
const invoiceInclude = { lines: { orderBy: { sourceLineId: "asc" } } } as const;

async function validateInvoiceSource(tx: Prisma.TransactionClient, companyId: string,
  source: Awaited<ReturnType<typeof getFulfillment>>,
  input: { financialYearId: string; effectiveDate: Date; lines: { sourceLineId: string; quantity: Prisma.Decimal | string }[] }) {
  if (source.stockDocument.status !== "POSTED" || input.effectiveDate < source.stockDocument.effectiveDate)
    throw fail("A posted fulfillment on or before the invoice date is required.", 409);
  const company = await tx.company.findUniqueOrThrow({ where: { id: companyId }, select: { currency: true } });
  if (company.currency !== source.order.currency || !(source.order.customer ?? source.order.supplier)?.active)
    throw fail("The fulfillment requires an active party and the current company currency.", 409);
  const year = await tx.financialYear.findFirst({ where: { companyId, id: input.financialYearId, status: "OPEN",
    startDate: { lte: input.effectiveDate }, endDate: { gte: input.effectiveDate } } });
  if (!year) throw fail("An open financial year containing the invoice date is required.", 409);

  const returns = await tx.tradeReturnLine.groupBy({
    by: ["sourceLineId"], where: { companyId, document: { fulfillmentId: source.id, stockDocument: { status: "POSTED" } } },
    _sum: { quantity: true }
  });
  const returned = new Map(returns.map(row => [row.sourceLineId, row._sum.quantity ?? 0]));
  const available = new Map(source.stockDocument.lines.map(line =>
    [line.id, new decimal(line.baseQuantity).minus(returned.get(line.id) ?? 0)]));
  for (const line of input.lines) {
    const quantity = new decimal(line.quantity);
    const remaining = available.get(line.sourceLineId);
    if (!remaining || !quantity.gt(0) || quantity.gt(remaining))
      throw fail("Invoice quantity exceeds the available fulfillment line quantity.", 409);
    available.delete(line.sourceLineId);
  }
}

tradeRouter.get(invoicePath, handle(async (req, res) => {
  const type = orderKind.parse(req.params.kind);
  const { companyId, userId } = req.auth!;
  const page = z.coerce.number().int().min(1).max(100000).default(1).parse(req.query.page);
  const invoices = await prisma.$transaction(async tx => {
    await assertActiveCompanyPermission(tx, userId, companyId!, moduleFor(type) + ".view");
    const source = await getFulfillment(tx, companyId!, identifier.parse(req.params.id), identifier.parse(req.params.fulfillmentId), type);
    return tx.tradeInvoice.findMany({ where: { companyId, fulfillmentId: source.id }, include: invoiceInclude,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 25, skip: (page - 1) * 25 });
  }, { isolationLevel: "RepeatableRead" });
  res.json({ data: { invoices } });
}));

tradeRouter.post(invoicePath, handle(async (req, res) => {
  const type = orderKind.parse(req.params.kind);
  const orderId = identifier.parse(req.params.id);
  const fulfillmentId = identifier.parse(req.params.fulfillmentId);
  const input = invoiceInput.parse(req.body);
  const key = z.string().min(8).max(128).parse(req.header("Idempotency-Key"));
  const requestHash = stockRequestHash({ type, orderId, fulfillmentId, input });
  const document = await tradeWrite(req, type, "create", async (tx, companyId, userId) => {
    const prior = await tx.tradeInvoice.findUnique({
      where: { companyId_idempotencyKey: { companyId, idempotencyKey: key } }, include: invoiceInclude
    });
    if (prior) {
      if (prior.requestHash !== requestHash) throw fail("This idempotency key belongs to another invoice request.", 409);
      return prior;
    }
    if ((type === "PURCHASE_ORDER") !== Boolean(input.supplierInvoiceNumber))
      throw fail("Supplier invoice number is required for purchase invoices only.");
    if (input.dueDate < input.effectiveDate) throw fail("Due date cannot precede the invoice date.");
    const source = await getFulfillment(tx, companyId, orderId, fulfillmentId, type);
    await validateInvoiceSource(tx, companyId, source, input);

    let pricedTotal = new decimal(0);
    let discountTotal = new decimal(0);
    const lines = input.lines.map(line => {
      const gross = new decimal(line.quantity).times(line.unitPrice).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
      const pricedAmount = gross.minus(line.discount);
      if (pricedAmount.lt(0)) throw fail("Line discount exceeds the rounded line price.");
      pricedTotal = pricedTotal.plus(pricedAmount);
      discountTotal = discountTotal.plus(line.discount);
      return { ...line, pricedAmount: pricedAmount.toFixed(2) };
    });
    if (pricedTotal.gte("1000000000000000000") || discountTotal.gte("1000000000000000000"))
      throw fail("Invoice amounts exceed supported precision.");
    const sequenceType = type === "SALES_ORDER" ? "SALES_INVOICE_DRAFT" : "PURCHASE_INVOICE_DRAFT";
    const sequence = await tx.documentSequence.upsert({ where: { companyId_type: { companyId, type: sequenceType } },
      create: { companyId, type: sequenceType, nextValue: 2n }, update: { nextValue: { increment: 1 } } });
    const row = await tx.tradeInvoice.create({ data: { companyId, fulfillmentId, financialYearId: input.financialYearId,
      effectiveDate: input.effectiveDate, dueDate: input.dueDate, priceBasis: input.priceBasis, currency: source.order.currency,
      supplierInvoiceNumber: input.supplierInvoiceNumber, number: sequenceType + "-" + (sequence.nextValue - 1n).toString().padStart(6, "0"),
      createdBy: userId, idempotencyKey: key, requestHash, pricedTotal: pricedTotal.toFixed(2), discountTotal: discountTotal.toFixed(2),
      lines: { createMany: { data: lines } }
    }, include: invoiceInclude });
    await writeAuditEvent(tx, { ...auditContext(req), companyId, actorUserId: userId, action: "trade.invoice_created",
      targetType: "TradeInvoice", targetId: row.id, outcome: "SUCCESS", metadata: { fulfillmentId } });
    return row;
  });
  res.status(201).json({ data: { document } });
}));

tradeRouter.post(invoicePath + "/:invoiceId/:action", handle(async (req, res) => {
  const type = orderKind.parse(req.params.kind);
  const action = z.enum(["submit", "approve", "cancel", "post"]).parse(req.params.action);
  const id = identifier.parse(req.params.invoiceId);
  const transitions = {
    submit: { permission: "edit", from: [TradeStatus.DRAFT], to: TradeStatus.SUBMITTED },
    approve: { permission: "approve", from: [TradeStatus.SUBMITTED], to: TradeStatus.APPROVED },
    cancel: { permission: "cancel", from: [TradeStatus.DRAFT, TradeStatus.SUBMITTED, TradeStatus.APPROVED], to: TradeStatus.CANCELLED },
    post: { permission: "approve", from: [TradeStatus.APPROVED], to: TradeStatus.APPROVED }
  };
  const transition = transitions[action];
  const document = await tradeWrite(req, type, transition.permission, async (tx, companyId, userId) => {
    const source = await getFulfillment(tx, companyId, identifier.parse(req.params.id), identifier.parse(req.params.fulfillmentId), type);
    const current = await tx.tradeInvoice.findFirst({ where: { companyId, id, fulfillmentId: source.id }, include: invoiceInclude });
    if (!current) throw fail("Invoice draft was not found.", 404);
    if (action === "post") throw Object.assign(fail("Invoice posting requires confirmed GST configuration.", 409),
      { code: "INVOICE_TAX_CONFIGURATION_REQUIRED" });
    if (current.status === transition.to) return current;
    if (!(transition.from as TradeStatus[]).includes(current.status)) throw fail("The invoice cannot make that transition.", 409);
    if (action !== "cancel") await validateInvoiceSource(tx, companyId, source, current);
    const row = await tx.tradeInvoice.update({ where: { id_companyId: { id, companyId } },
      data: { status: transition.to }, include: invoiceInclude });
    await writeAuditEvent(tx, { ...auditContext(req), companyId, actorUserId: userId, action: "trade.invoice_" + action,
      targetType: "TradeInvoice", targetId: id, outcome: "SUCCESS" });
    return row;
  });
  res.json({ data: { document } });
}));

const fundsPath = "/funds/:fundKind";
const fundsKind = z.nativeEnum(TradeFundsKind);
const fundDate = fulfillmentInput.shape.effectiveDate;
const fundsInput = z.object({
  partyId: identifier,
  financialYearId: identifier,
  effectiveDate: fundDate,
  sourceId: identifier.optional(),
  amount: z.string().regex(/^\d{1,18}(\.\d{1,2})?$/),
  method: z.enum(["CASH", "BANK"]),
  externalReference: z.string().trim().min(1).max(100)
}).strict();
const fundsReversalInput = z.object({
  effectiveDate: fundDate, financialYearId: identifier, reason: z.string().trim().min(1).max(1000)
}).strict();
const isRefund = (kind: TradeFundsKind) => kind.endsWith("_REFUND");
function fundsParty(kind: TradeFundsKind, partyId: string) {
  return kind.startsWith("CUSTOMER_") ? { customerId: partyId, supplierId: null } : { supplierId: partyId, customerId: null };
}

async function validateFundsPeriod(tx: Prisma.TransactionClient, companyId: string, financialYearId: string, effectiveDate: Date) {
  if (!await tx.financialYear.findFirst({ where: { id: financialYearId, companyId, status: "OPEN",
    startDate: { lte: effectiveDate }, endDate: { gte: effectiveDate } }, select: { id: true } }))
    throw fail("An open financial year containing the effective date is required.", 409);
}

async function getRefundSource(tx: Prisma.TransactionClient, companyId: string, input: {
  kind: TradeFundsKind; sourceId?: string | null; partyId: string; currency: string; effectiveDate: Date;
}) {
  const kinds: TradeFundsKind[] = input.kind === "CUSTOMER_REFUND"
    ? ["CUSTOMER_ADVANCE", "CUSTOMER_RECEIPT"] : ["SUPPLIER_ADVANCE", "SUPPLIER_PAYMENT"];
  const source = await tx.tradeFunds.findFirst({ where: { id: input.sourceId!, companyId,
    ...fundsParty(input.kind, input.partyId), kind: { in: kinds }, currency: input.currency,
    postedAt: { not: null }, reversedOn: null, effectiveDate: { lte: input.effectiveDate } } });
  if (!source) throw fail("Refund needs an active posted funds source for this party and currency.", 409);
  return source;
}

tradeRouter.get(fundsPath, handle(async (req, res) => {
  const kind = fundsKind.parse(req.params.fundKind);
  const { companyId, userId } = req.auth!;
  const { page, partyId } = z.object({
    page: z.coerce.number().int().min(1).max(100000).default(1), partyId: identifier.optional()
  }).parse(req.query);
  const funds = await prisma.$transaction(async tx => {
    await assertActiveCompanyPermission(tx, userId, companyId!, moduleFor(kind) + ".view");
    const rows = await tx.tradeFunds.findMany({ where: { companyId, kind, ...(partyId && fundsParty(kind, partyId)) },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 25, skip: (page - 1) * 25 });
    const refunds = isRefund(kind) ? [] : await tx.tradeFunds.groupBy({
      by: ["sourceId"], where: { companyId, sourceId: { in: rows.map(row => row.id) },
        postedAt: { not: null }, reversedOn: null }, _sum: { amount: true }
    });
    const bySource = new Map(refunds.map(row => [row.sourceId, row._sum.amount]));
    return rows.map(row => ({ ...row, unallocatedAmount: !isRefund(kind) && row.postedAt && !row.reversedOn
      ? new decimal(row.amount).minus(bySource.get(row.id) ?? 0) : null }));
  }, { isolationLevel: "RepeatableRead" });
  res.json({ data: { funds } });
}));

tradeRouter.post(fundsPath, handle(async (req, res) => {
  const kind = fundsKind.parse(req.params.fundKind);
  const input = fundsInput.parse(req.body);
  const key = z.string().min(8).max(128).parse(req.header("Idempotency-Key"));
  const requestHash = stockRequestHash({ kind, input });
  const document = await tradeWrite(req, kind, "create", async (tx, companyId, userId) => {
    const prior = await tx.tradeFunds.findUnique({ where: { companyId_idempotencyKey: { companyId, idempotencyKey: key } } });
    if (prior) {
      if (prior.requestHash !== requestHash) throw fail("This idempotency key belongs to another funds request.", 409);
      return prior;
    }
    if (isRefund(kind) !== Boolean(input.sourceId)) throw fail("A source ID is required for refunds only.");
    const amount = new decimal(input.amount);
    if (!amount.gt(0)) throw fail("The amount must be positive.");
    await validateFundsPeriod(tx, companyId, input.financialYearId, input.effectiveDate);
    const partyScope = { id: input.partyId, companyId, active: isRefund(kind) ? undefined : true };
    const party = kind.startsWith("CUSTOMER_") ? await tx.customer.findFirst({ where: partyScope })
      : await tx.supplier.findFirst({ where: partyScope });
    if (!party) throw fail("The party is unavailable.", 404);
    const { currency } = await tx.company.findUniqueOrThrow({ where: { id: companyId }, select: { currency: true } });
    if (isRefund(kind)) {
      const source = await getRefundSource(tx, companyId, { ...input, kind, currency });
      if (source.amount.lt(amount)) throw fail("Refund exceeds the source amount.", 409);
    }
    const sequence = await tx.documentSequence.upsert({ where: { companyId_type: { companyId, type: kind } },
      create: { companyId, type: kind, nextValue: 2n }, update: { nextValue: { increment: 1 } } });
    const row = await tx.tradeFunds.create({ data: { companyId, kind, currency, ...fundsParty(kind, input.partyId),
      effectiveDate: input.effectiveDate, financialYearId: input.financialYearId, sourceId: input.sourceId,
      method: input.method, externalReference: input.externalReference, amount: amount.toFixed(2),
      number: kind + "-" + (sequence.nextValue - 1n).toString().padStart(6, "0"), idempotencyKey: key, requestHash, createdBy: userId } });
    await writeAuditEvent(tx, { ...auditContext(req), companyId, actorUserId: userId, action: "trade.funds_created",
      targetType: "TradeFunds", targetId: row.id, outcome: "SUCCESS", metadata: { kind } });
    return row;
  });
  res.status(201).json({ data: { document } });
}));

tradeRouter.post(fundsPath + "/:fundsId/:action", handle(async (req, res) => {
  const kind = fundsKind.parse(req.params.fundKind);
  const id = identifier.parse(req.params.fundsId);
  const action = z.enum(["submit", "approve", "cancel", "post", "reverse"]).parse(req.params.action);
  const reversal = action === "reverse" ? fundsReversalInput.parse(req.body) : undefined;
  const transitions = {
    submit: { permission: "edit", from: [TradeStatus.DRAFT], to: TradeStatus.SUBMITTED },
    approve: { permission: "approve", from: [TradeStatus.SUBMITTED], to: TradeStatus.APPROVED },
    cancel: { permission: "cancel", from: [TradeStatus.DRAFT, TradeStatus.SUBMITTED, TradeStatus.APPROVED], to: TradeStatus.CANCELLED },
    post: { permission: "approve", from: [TradeStatus.APPROVED], to: TradeStatus.APPROVED },
    reverse: { permission: "cancel", from: [TradeStatus.APPROVED], to: TradeStatus.APPROVED }
  };
  const transition = transitions[action];
  const document = await tradeWrite(req, kind, transition.permission, async (tx, companyId, userId) => {
    const current = await tx.tradeFunds.findFirst({ where: { companyId, id, kind }, include: {
      customer: { select: { active: true } }, supplier: { select: { active: true } }
    } });
    if (!current) throw fail("Funds document was not found.", 404);
    const audit = { ...auditContext(req), companyId, actorUserId: userId };
    let data: Prisma.TradeFundsUncheckedUpdateInput;
    if (reversal) {
      const hash = stockRequestHash({ id, reversal });
      if (current.reversedOn) {
        if (current.reversalHash !== hash) throw fail("The funds document was already reversed with different details.", 409);
        return current;
      }
      if (!current.postedAt || reversal.effectiveDate < current.effectiveDate)
        throw fail("Reversal needs a posted document on or before the reversal date.", 409);
      await validateFundsPeriod(tx, companyId, reversal.financialYearId, reversal.effectiveDate);
      const laterRefund = await tx.tradeFunds.findFirst({ where: { companyId, sourceId: id, postedAt: { not: null },
        OR: [{ reversedOn: null }, { reversedOn: { gt: reversal.effectiveDate } }] }, select: { id: true } });
      if (laterRefund) throw fail("Reverse dependent refunds first and use a date on or after their reversal.", 409);
      data = { reversedOn: reversal.effectiveDate, reversalFinancialYearId: reversal.financialYearId,
        reversalReason: reversal.reason, reversalHash: hash };
    } else if (action === "post") {
      if (current.postedAt) return current;
      if (current.status !== TradeStatus.APPROVED) throw fail("Approve the funds document before posting.", 409);
      await validateFundsPeriod(tx, companyId, current.financialYearId, current.effectiveDate);
      const { currency } = await tx.company.findUniqueOrThrow({ where: { id: companyId }, select: { currency: true } });
      if (currency !== current.currency || (!isRefund(kind) && !(current.customer ?? current.supplier)?.active))
        throw fail("Posting needs the current company currency and an eligible party.", 409);
      const partyId = (current.customerId ?? current.supplierId)!;
      const party = fundsParty(kind, partyId);
      const sameDirection: TradeFundsKind[] = isRefund(kind) ? [kind] : kind.startsWith("CUSTOMER_")
        ? ["CUSTOMER_ADVANCE", "CUSTOMER_RECEIPT"] : ["SUPPLIER_ADVANCE", "SUPPLIER_PAYMENT"];
      if (await tx.tradeFunds.findFirst({ where: { companyId, ...party, kind: { in: sameDirection }, postedAt: { not: null },
        reversedOn: null, method: current.method, externalReference: current.externalReference }, select: { id: true } }))
        throw fail("This funds reference is already posted for the party, method and direction.", 409);
      if (isRefund(kind)) {
        const source = await getRefundSource(tx, companyId, { ...current, partyId });
        const refunds = { companyId, sourceId: source.id, postedAt: { not: null } };
        const history = await tx.tradeFunds.aggregate({ where: refunds, _max: { effectiveDate: true, reversedOn: true } });
        if ((history._max.effectiveDate && current.effectiveDate < history._max.effectiveDate) ||
          (history._max.reversedOn && current.effectiveDate < history._max.reversedOn))
          throw fail("Refund cannot precede posted refund history for the source.", 409);
        const active = await tx.tradeFunds.aggregate({ where: { ...refunds, reversedOn: null }, _sum: { amount: true } });
        if (new decimal(active._sum.amount ?? 0).plus(current.amount).gt(source.amount))
          throw fail("Refund exceeds the remaining unallocated amount.", 409);
      }
      data = { postedAt: new Date() };
    } else {
      if (current.status === transition.to) return current;
      if (current.postedAt || !(transition.from as TradeStatus[]).includes(current.status))
        throw fail("The funds document cannot make that transition.", 409);
      data = { status: transition.to };
    }
    const row = await tx.tradeFunds.update({ where: { id_companyId: { id, companyId } }, data });
    await writeAuditEvent(tx, { ...audit, action: "trade.funds_" + action, targetType: "TradeFunds",
      targetId: id, outcome: "SUCCESS", metadata: { kind, sourceId: current.sourceId } });
    return row;
  });
  res.json({ data: { document } });
}));

tradeRouter.post("/:kind/:id/:action", handle(async (req, res) => {
  const type = kind.parse(req.params.kind);
  const id = identifier.parse(req.params.id);
  const action = z.enum(["submit", "approve", "cancel"]).parse(req.params.action);
  const transitions = {
    submit: { permission: "edit", from: [TradeStatus.DRAFT], to: TradeStatus.SUBMITTED },
    approve: { permission: "approve", from: [TradeStatus.SUBMITTED], to: TradeStatus.APPROVED },
    cancel: { permission: "cancel", from: [TradeStatus.DRAFT, TradeStatus.SUBMITTED], to: TradeStatus.CANCELLED }
  };
  const transition = transitions[action];
  const document = await tradeWrite(req, type, transition.permission, async (tx, companyId, userId) => {
    const current = await tx.tradeDocument.findFirst({ where: { id, companyId, kind: type }, include });
    if (!current) throw fail("Commercial document was not found.", 404);
    if (current.status === transition.to) return current;
    if (!(transition.from as TradeStatus[]).includes(current.status)) throw fail("The document cannot make that transition.", 409);
    const row = await tx.tradeDocument.update({ where: { id_companyId: { id, companyId } }, data: { status: transition.to }, include });
    await writeAuditEvent(tx, { ...auditContext(req), companyId, actorUserId: userId, action: "trade.document_" + action,
      targetType: "TradeDocument", targetId: row.id, outcome: "SUCCESS" });
    return row;
  });
  res.json({ data: { document } });
}));
