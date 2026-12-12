import { after, before, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import express from "express";
import { prisma } from "../../database/prisma";
import { errorHandler } from "../../middleware/error-handler";
import { tokenDigest } from "../auth/password";
import { seedCompanyRoles } from "../companies/role-seed";
import { inventoryRouter } from "../inventory/inventory.routes";
import { tradeRouter } from "./trade.routes";

let server: Server;
let base: string;

before(async () => {
  assert.match(new URL(process.env.DATABASE_URL!).pathname, /_test$/);
  const app = express();
  app.use(express.json());
  app.use("/trade", tradeRouter);
  app.use(inventoryRouter);
  app.use(errorHandler);
  await new Promise<void>((resolve, reject) => {
    server = app.listen(0, "127.0.0.1", error => error ? reject(error) : resolve());
    server.once("error", reject);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  base = "http://127.0.0.1:" + address.port + "/trade/";
});

after(async () => {
  if (server) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  await prisma.$disconnect();
});

async function fixture() {
  const company = await prisma.company.create({ data: { name: "Trade " + randomUUID() } });
  const roles = await prisma.$transaction(tx => seedCompanyRoles(tx, company.id));
  const login = async (roleId: string) => {
    const token = randomUUID();
    const user = await prisma.user.create({
      data: { email: token + "@example.invalid", displayName: "Trader", passwordHash: "fixture", ownerApprovedAt: new Date() }
    });
    await prisma.companyMembership.create({ data: { companyId: company.id, userId: user.id, roleId, status: "ACTIVE" } });
    await prisma.authSession.create({ data: { tokenHash: tokenDigest(token), userId: user.id, activeCompanyId: company.id,
      expiresAt: new Date(Date.now() + 60_000) } });
    return (path: string, body?: unknown, key = randomUUID()) => fetch(path.startsWith("/") ? new URL(path, base).href : base + path, { method: body === undefined ? "GET" : "POST",
      headers: { cookie: "stockerp_session=" + token, "X-Trade-Company": company.id, "X-Stock-Company": company.id, "Idempotency-Key": key, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body) });
  };
  const api = await login(roles.companyAdminRoleId);
  const unit = await prisma.unitOfMeasure.findUniqueOrThrow({ where: { companyId_code: { companyId: company.id, code: "EA" } } });
  const item = await prisma.item.create({ data: { companyId: company.id, baseUnitId: unit.id, name: "Item", code: "ITEM" } });
  const customer = await prisma.customer.create({ data: { companyId: company.id, name: "Buyer", code: "BUY" } });
  const supplier = await prisma.supplier.create({ data: { companyId: company.id, name: "Supplier", code: "SUP" } });
  const executive = await login(roles.roles.find(role => role.code === "SALES_EXECUTIVE")!.id);
  return { company, item, customer, supplier, api, executive };
}

it("approves sales enquiries, quotations, revisions and orders with exact decimal totals", async () => {
  const f = await fixture();
  const body = { partyId: f.customer.id, effectiveDate: "2026-11-26",
    lines: [{ itemId: f.item.id, quantity: "3", unitPrice: "0.335" }] };
  assert.equal((await f.executive("SALES_QUOTATION/options")).status, 200);
  assert.equal((await f.executive("PURCHASE_ORDER/options")).status, 403);

  const approve = async (kind: string, sourceId?: string) => {
    const response = await f.api(kind, { ...body, sourceId });
    const { data, error } = await response.json();
    assert.equal(response.status, 201, JSON.stringify(error));
    assert.equal(data.document.total, "1.01");
    const path = kind + "/" + data.document.id;
    assert.equal((await f.api(path + "/approve", {})).status, 409);
    assert.equal((await f.api(path + "/submit", {})).status, 200);
    assert.equal((await f.executive(path + "/approve", {})).status, 403);
    const outcomes = await Promise.all([f.api(path + "/approve", {}), f.api(path + "/approve", {})]);
    assert.deepEqual(outcomes.map(row => row.status), [200, 200]);
    assert.equal(await prisma.auditEvent.count({ where: { companyId: f.company.id, targetId: data.document.id,
      action: "trade.document_approve" } }), 1);
    return data.document.id as string;
  };
  const enquiry = await approve("SALES_ENQUIRY");
  const quote = await approve("SALES_QUOTATION", enquiry);
  const revision = await approve("SALES_QUOTATION", quote);
  await approve("SALES_ORDER", revision);
  assert.equal(await prisma.stockLedgerEntry.count({ where: { companyId: f.company.id } }), 0);
  const foreign = await fixture();
  assert.equal((await foreign.api("SALES_QUOTATION/" + quote + "/cancel", {})).status, 404);
  assert.equal((await f.api("SALES_ORDER", { ...body, partyId: foreign.customer.id })).status, 404);
});

it("links an approved purchase indent to a supplier order without creating inventory", async () => {
  const f = await fixture();
  const body = { effectiveDate: "2026-11-26", lines: [{ itemId: f.item.id, quantity: "2", unitPrice: "8" }] };
  const indent = await f.api("PURCHASE_INDENT", body);
  assert.equal(indent.status, 201);
  const id = (await indent.json()).data.document.id;
  assert.equal((await f.api("PURCHASE_ORDER", { ...body, partyId: f.supplier.id, sourceId: id })).status, 409);
  assert.equal((await f.api("PURCHASE_INDENT/" + id + "/submit", {})).status, 200);
  assert.equal((await f.api("PURCHASE_INDENT/" + id + "/approve", {})).status, 200);
  assert.equal((await f.api("PURCHASE_ORDER", { ...body, partyId: f.supplier.id, sourceId: id })).status, 201);
  assert.equal(await prisma.stockDocument.count({ where: { companyId: f.company.id } }), 0);
});

it("posts fulfillment and returns, generates delivery forms, and prepares fulfillment-linked invoices", async () => {
  const f = await fixture();
  const companyId = f.company.id;
  const effectiveDate = "2026-11-26";
  const year = await prisma.financialYear.create({ data: {
    companyId, code: "TEST", timezone: "UTC", startDate: new Date("2026-01-01"), endDate: new Date("2026-12-31")
  } });
  const locationId = randomUUID();
  await prisma.warehouseLocation.create({ data: { id: locationId, warehouseId: locationId, companyId,
    type: "WAREHOUSE", code: "MAIN", name: "Main" } });
  const opening = await f.api("/stock-documents", {
    type: "OPENING", financialYearId: year.id, effectiveDate, lines: [{ itemId: f.item.id, locationId, quantity: "1", unitCost: "2" }]
  });
  assert.equal(opening.status, 201);
  const openingId = (await opening.json()).data.document.id;
  assert.equal((await f.api("/stock-documents/" + openingId + "/post", {})).status, 200);

  const approve = async (kind: string, partyId: string) => {
    const response = await f.api(kind, { partyId, effectiveDate,
      lines: [{ itemId: f.item.id, quantity: "5", unitPrice: "4" }] });
    assert.equal(response.status, 201);
    const order = (await response.json()).data.document;
    const path = kind + "/" + order.id;
    assert.equal((await f.api(path + "/submit", {})).status, 200);
    assert.equal((await f.api(path + "/approve", {})).status, 200);
    return { path, lineId: order.lines[0].id };
  };
  const purchase = await approve("PURCHASE_ORDER", f.supplier.id);
  const fulfillment = (orderLineId: string, quantity: string) => ({
    financialYearId: year.id, effectiveDate, lines: [{ orderLineId, locationId, quantity }]
  });
  await prisma.company.update({ where: { id: companyId }, data: { currency: "USD" } });
  assert.equal((await f.api(purchase.path + "/fulfill", fulfillment(purchase.lineId, "1"))).status, 409);
  await prisma.company.update({ where: { id: companyId }, data: { currency: "INR" } });
  const key = randomUUID();
  const request = fulfillment(purchase.lineId, "4");
  const received = await f.api(purchase.path + "/fulfill", request, key);
  const body = await received.json();
  assert.equal(received.status, 201, JSON.stringify(body.error));
  const receipt = body.data.fulfillment;
  const replay = await f.api(purchase.path + "/fulfill", request, key);
  assert.equal(replay.status, 201);
  assert.equal((await replay.json()).data.fulfillment.id, receipt.id);
  assert.equal((await f.api(purchase.path + "/fulfill", fulfillment(purchase.lineId, "2"))).status, 409);
  assert.equal(await prisma.stockLedgerEntry.count({ where: { companyId, documentId: receipt.stockDocumentId } }), 1);
  const receiptLedger = await prisma.stockLedgerEntry.findFirstOrThrow({ where: { companyId, documentId: receipt.stockDocumentId } });
  assert.equal(receiptLedger.signedInventoryValue.toString(), "16");

  const sales = await approve("SALES_ORDER", f.customer.id);
  const competitors = await Promise.all([f.api(sales.path + "/fulfill", fulfillment(sales.lineId, "3")),
    f.api(sales.path + "/fulfill", fulfillment(sales.lineId, "3"))]);
  assert.deepEqual(competitors.map(response => response.status).sort(), [201,409]);
  const delivery = (await competitors.find(response => response.ok)!.json()).data.fulfillment;
  assert.equal((await f.api("/stock-documents/" + delivery.stockDocumentId + "/reverse", { reason: "Delivery voided" })).status, 201);
  const finalDelivery = await f.api(sales.path + "/fulfill", fulfillment(sales.lineId, "5"));
  assert.equal(finalDelivery.status, 201);
  const delivered = (await finalDelivery.json()).data.fulfillment;
  const balance = await prisma.stockBalance.findFirstOrThrow({ where: { companyId, itemId: f.item.id, locationId } });
  assert.equal(balance.baseQuantity.toString(), "0");
  assert.equal(balance.inventoryValue.toString(), "0");

  const deliveryPath = sales.path + "/fulfillments/" + delivered.id;
  const challan = await f.api(deliveryPath + "/delivery-challan");
  assert.equal(challan.status, 200);
  assert.equal((await challan.json()).data.document.lines[0].quantity, "5");
  const note = await f.api(deliveryPath + "/delivery-note?format=html");
  assert.equal(note.status, 200);
  assert.match(await note.text(), /<h1>Delivery note<\/h1>/);

  const returnDraft = async (path: string, stockDocumentId: string, quantity: string) => {
    const source = await prisma.stockDocumentLine.findFirstOrThrow({ where: { companyId, documentId: stockDocumentId } });
    const input = { financialYearId: year.id, effectiveDate, lines: [{ sourceLineId: source.id, locationId, quantity }] };
    const draftKey = randomUUID();
    const draft = await f.api(path + "/returns", input, draftKey);
    const payload = await draft.json();
    assert.equal(draft.status, 201, JSON.stringify(payload.error));
    const repeat = await f.api(path + "/returns", input, draftKey);
    assert.equal((await repeat.json()).data.document.id, payload.data.document.id);
    const returnPath = path + "/returns/" + payload.data.document.id;
    assert.equal((await f.api(returnPath + "/post", {})).status, 409);
    assert.equal((await f.api(returnPath + "/submit", {})).status, 200);
    if (path.startsWith("SALES")) assert.equal((await f.executive(returnPath + "/approve", {})).status, 403);
    assert.equal((await f.api(returnPath + "/approve", {})).status, 200);
    return returnPath;
  };
  const drafts = await Promise.all([returnDraft(deliveryPath, delivered.stockDocumentId, "3"),
    returnDraft(deliveryPath, delivered.stockDocumentId, "3")]);
  const postings = await Promise.all(drafts.map(path => f.api(path + "/post", {})));
  assert.deepEqual(postings.map(response => response.status).sort(), [200, 409]);
  const winner = postings.findIndex(response => response.ok);
  const returned = (await postings[winner].json()).data.document;
  assert.equal((await (await f.api(drafts[winner] + "/post", {})).json()).data.document.stockDocument.id, returned.stockDocument.id);
  const stock = await prisma.stockLedgerEntry.findMany({ where: { companyId, documentId: returned.stockDocument.id } });
  assert.deepEqual(stock.map(entry => [entry.signedBaseQuantity.toString(), entry.signedInventoryValue.toString()]), [["3", "10.8"]]);
  assert.equal(await prisma.auditEvent.count({ where: { companyId, targetId: returned.id, action: "trade.return_post" } }), 1);
  const foreign = await fixture();
  assert.equal((await foreign.api(deliveryPath + "/returns")).status, 404);
  assert.equal((await f.api("/stock-documents/" + delivered.stockDocumentId + "/reverse", { reason: "Dependent return" })).status, 409);
  assert.equal((await f.api("/stock-documents/" + returned.stockDocument.id + "/reverse", { reason: "Return reversed" })).status, 201);
  assert.equal(await prisma.auditEvent.count({ where: { companyId, targetId: returned.id, action: "trade.return_reverse" } }), 1);
  assert.equal((await f.api(drafts[1 - winner] + "/post", {})).status, 200);

  const purchasePath = purchase.path + "/fulfillments/" + receipt.id;
  const purchaseReturn = await returnDraft(purchasePath, receipt.stockDocumentId, "2");
  const outbound = await f.api(purchaseReturn + "/post", {});
  const outboundBody = await outbound.json();
  assert.equal(outbound.status, 200, JSON.stringify(outboundBody.error));
  const issue = await prisma.stockLedgerEntry.findFirstOrThrow({ where: { companyId, documentId: outboundBody.data.document.stockDocument.id } });
  assert.equal(issue.signedBaseQuantity.toString(), "-2");
  assert.equal(issue.signedInventoryValue.toString(), "-7.2");

  const invoiceDraft = async (path: string, stockDocumentId: string, supplierInvoiceNumber?: string) => {
    const { id: sourceLineId } = await prisma.stockDocumentLine.findFirstOrThrow({ where: { companyId, documentId: stockDocumentId } });
    const input = { financialYearId: year.id, effectiveDate, dueDate: "2026-12-26", supplierInvoiceNumber,
      priceBasis: supplierInvoiceNumber ? "TAX_INCLUSIVE" : "TAX_EXCLUSIVE",
      lines: [{ sourceLineId, quantity: "2", unitPrice: "0.3375", discount: "0.10" }] };
    const stockCount = await prisma.stockLedgerEntry.count({ where: { companyId } });
    const key = randomUUID();
    const response = await f.api(path + "/invoices", input, key);
    const payload = await response.json();
    assert.equal(response.status, 201, JSON.stringify(payload.error));
    const invoice = payload.data.document;
    assert.equal(invoice.pricedTotal, "0.58");
    assert.equal(invoice.discountTotal, "0.1");
    assert.equal((await (await f.api(path + "/invoices", input, key)).json()).data.document.id, invoice.id);
    assert.equal((await f.api(path + "/invoices", { ...input, lines: [{ ...input.lines[0], quantity: "3" }] })).status, 409);
    assert.equal((await f.api(path + "/invoices", { ...input, lines: [{ ...input.lines[0], discount: "0.69" }] })).status, 400);
    assert.equal((await foreign.api(path + "/invoices")).status, 404);
    const invoicePath = path + "/invoices/" + invoice.id;
    assert.equal((await f.api(invoicePath + "/submit", {})).status, 200);
    if (!supplierInvoiceNumber) assert.equal((await f.executive(invoicePath + "/approve", {})).status, 403);
    assert.equal((await f.api(invoicePath + "/approve", {})).status, 200);
    const posting = await f.api(invoicePath + "/post", {});
    assert.equal(posting.status, 409);
    assert.equal((await posting.json()).error.code, "INVOICE_TAX_CONFIGURATION_REQUIRED");
    assert.equal(await prisma.auditEvent.count({ where: { companyId, targetId: invoice.id, action: "trade.invoice_approve" } }), 1);
    assert.equal((await f.api(invoicePath + "/cancel", {})).status, 200);
    assert.equal(await prisma.stockLedgerEntry.count({ where: { companyId } }), stockCount);
  };
  await invoiceDraft(deliveryPath, delivered.stockDocumentId);
  await invoiceDraft(purchasePath, receipt.stockDocumentId, "SUP-INV-001");

});

it("tracks advances and unallocated receipts and payments, serializes refunds, and retains reversals", async () => {
  const f = await fixture();
  const foreign = await fixture();
  const companyId = f.company.id;
  const year = await prisma.financialYear.create({ data: {
    companyId, code: "TEST", timezone: "UTC", startDate: new Date("2026-01-01"), endDate: new Date("2026-12-31")
  } });
  const period = { financialYearId: year.id, effectiveDate: "2026-11-26" };
  const prepare = async (kind: string, partyId: string, amount: string, sourceId?: string, reference = randomUUID()) => {
    const path = "funds/" + kind;
    const input = { ...period, partyId, amount, sourceId, method: "BANK", externalReference: reference };
    const key = randomUUID();
    const response = await f.api(path, input, key);
    const payload = await response.json();
    assert.equal(response.status, 201, JSON.stringify(payload.error));
    const id = payload.data.document.id;
    assert.equal((await (await f.api(path, input, key)).json()).data.document.id, id);
    assert.equal((await f.api(path, { ...input, amount: "1" }, key)).status, 409);
    const documentPath = path + "/" + id;
    assert.equal((await f.api(documentPath + "/post", {})).status, 409);
    assert.equal((await f.api(documentPath + "/submit", {})).status, 200);
    assert.equal((await f.api(documentPath + "/approve", {})).status, 200);
    return { id, path: documentPath, reference };
  };
  const reversal = { ...period, reason: "Bank transaction reversed" };
  assert.equal((await f.executive("funds/SUPPLIER_PAYMENT")).status, 403);
  for (const [kind, refundKind, partyId] of [
    ["CUSTOMER_ADVANCE", "CUSTOMER_REFUND", f.customer.id], ["SUPPLIER_PAYMENT", "SUPPLIER_REFUND", f.supplier.id]
  ] as const) {
    const source = await prepare(kind, partyId, "12.30");
    assert.equal((await foreign.api(source.path + "/post", {})).status, 404);
    if (kind.startsWith("CUSTOMER")) assert.equal((await f.executive(source.path + "/post", {})).status, 403);
    const outcomes = await Promise.all([f.api(source.path + "/post", {}), f.api(source.path + "/post", {})]);
    assert.deepEqual(outcomes.map(response => response.status), [200, 200]);
    assert.equal(await prisma.auditEvent.count({ where: { companyId, targetId: source.id, action: "trade.funds_post" } }), 1);
    const duplicate = await prepare(kind, partyId, "12.30", undefined, source.reference);
    assert.equal((await f.api(duplicate.path + "/post", {})).status, 409);
    assert.equal((await f.api(duplicate.path + "/cancel", {})).status, 200);
    const refunds = await Promise.all([prepare(refundKind, partyId, "7", source.id), prepare(refundKind, partyId, "7", source.id)]);
    const posting = await Promise.all(refunds.map(row => f.api(row.path + "/post", {})));
    assert.deepEqual(posting.map(response => response.status).sort(), [200, 409]);
    const winner = posting.findIndex(response => response.ok);
    const available = async () => (await (await f.api("funds/" + kind + "?partyId=" + partyId)).json()).data.funds
      .find((row: { id: string }) => row.id === source.id).unallocatedAmount;
    assert.equal(await available(), "5.3");
    assert.equal((await f.api(source.path + "/reverse", reversal)).status, 409);
    const reversePath = refunds[winner].path + "/reverse";
    assert.equal((await f.api(reversePath, reversal)).status, 200);
    assert.equal((await f.api(reversePath, reversal)).status, 200);
    assert.equal((await f.api(reversePath, { ...reversal, reason: "Changed" })).status, 409);
    assert.equal(await available(), "12.3");
    assert.equal((await f.api(refunds[1 - winner].path + "/post", {})).status, 200);
    assert.equal((await f.api(refunds[1 - winner].path + "/reverse", reversal)).status, 200);
    assert.equal((await f.api(source.path + "/reverse", reversal)).status, 200);
    assert.equal(await available(), null);
  }
  for (const [kind, partyId] of [["CUSTOMER_RECEIPT", f.customer.id], ["SUPPLIER_ADVANCE", f.supplier.id]]) {
    const document = await prepare(kind, partyId, "1.25");
    assert.equal((await f.api(document.path + "/post", {})).status, 200);
  }
  assert.equal(await prisma.stockLedgerEntry.count({ where: { companyId } }), 0);
});
