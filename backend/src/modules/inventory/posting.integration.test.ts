import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Server } from "node:http";
import express, { type RequestHandler } from "express";
import { prisma } from "../../database/prisma";
import { errorHandler } from "../../middleware/error-handler";
import { tokenDigest } from "../auth/password";
import { companiesRouter } from "../companies/companies.routes";
import { seedCompanyRoles } from "../companies/role-seed";
import { inventoryRouter } from "./inventory.routes";
import { rememberStockDocument, replayStockDocument, stockRequestHash } from "./stock-idempotency";

const oldDay = "2026-01-01";
const postingDay = "2026-01-02";
const testDate = (day: string) => new Date(day + "T00:00:00.000Z");
let server: Server;
let baseUrl: string;
const sessionCompanies = new Map<string, string>();

async function session(companyId: string, roleId: string) {
  const token = randomUUID();
  const user = await prisma.user.create({
    data: { email: token + "@example.invalid", passwordHash: "fixture", displayName: "Stock tester", ownerApprovedAt: new Date() }
  });
  await prisma.companyMembership.create({ data: { userId: user.id, companyId, roleId, status: "ACTIVE" } });
  await prisma.authSession.create({ data: { tokenHash: tokenDigest(token), userId: user.id, activeCompanyId: companyId,
    expiresAt: new Date(Date.now() + 60_000) } });
  const cookie = "stockerp_session=" + token;
  sessionCompanies.set(cookie, companyId);
  return cookie;
}

async function fixture() {
  const company = await prisma.company.create({ data: { name: "Posting fixture " + randomUUID() } });
  const roles = await prisma.$transaction(tx => seedCompanyRoles(tx, company.id));
  const cookie = await session(company.id, roles.companyAdminRoleId);
  const year = await prisma.financialYear.create({ data: { companyId: company.id, code: "TEST", timezone: "UTC",
    startDate: testDate(oldDay), endDate: testDate("2026-12-31") } });
  const unit = await prisma.unitOfMeasure.findUniqueOrThrow({ where: { companyId_code: { companyId: company.id, code: "EA" } } });
  const item = await prisma.item.create({ data: { companyId: company.id, code: "ITEM", name: "Item", baseUnitId: unit.id } });
  const locationId = randomUUID();
  const warehouse = await prisma.warehouseLocation.create({ data: { id: locationId, warehouseId: locationId,
    companyId: company.id, type: "WAREHOUSE", code: "MAIN", name: "Main" } });
  return { company, cookie, year, unit, item, warehouse, roles: roles.roles };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Reply = { status: number; id?: string; code?: string; documentStatus?: string };

async function request(cookie: string, path: string, body?: unknown, key: string | null = randomUUID(), method = body === undefined ? "GET" : "POST", expectedCompany: string | null = sessionCompanies.get(cookie) ?? null, dropResponse = false): Promise<Reply> {
  const response = await fetch(baseUrl + path, {
    method, headers: { cookie, "Content-Type": "application/json", ...(key ? { "Idempotency-Key": key } : {}),
      ...(expectedCompany ? { "X-Stock-Company": expectedCompany } : {}),
      ...(dropResponse ? { "X-Test-Drop-Response": "1" } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const json = await response.json();
  return { status: response.status, id: json.data?.document?.id, code: json.error?.code, documentStatus: json.data?.document?.status };
}

function draft(f: Fixture, type: string, quantity: string, effectiveDate = postingDay, locationId = f.warehouse.id) {
  return { type, financialYearId: f.year.id, effectiveDate,
    lines: [{ itemId: f.item.id, locationId, quantity, unitCost: "2", destinationLocationId: undefined as string | undefined }] };
}

function post(f: Fixture, id: string, key = randomUUID()) {
  return request(f.cookie, "/stock-documents/" + id + "/post", {}, key);
}

async function create(f: Fixture, body: unknown) {
  const result = await request(f.cookie, "/stock-documents", body, randomUUID());
  assert.equal(result.status, 201, JSON.stringify(result));
  assert.ok(result.id);
  return result.id;
}

async function open(f: Fixture, locationId = f.warehouse.id) {
  const id = await create(f, draft(f, "OPENING", "10", postingDay, locationId));
  assert.equal((await post(f, id)).status, 200);
}

describe("Phase 2 stock posting HTTP integration", () => {
  before(async () => {
    assert.match(new URL(process.env.DATABASE_URL!).pathname, /_test$/);
    const app = express();
    const dropSuccessfulResponse: RequestHandler = (req, res, next) => {
      const json = res.json.bind(res);
      res.json = body => {
        if (req.header("X-Test-Drop-Response") && res.statusCode < 300) {
          res.destroy();
          return res;
        }
        return json(body);
      };
      next();
    };
    app.use(express.json(), dropSuccessfulResponse);
    app.use("/companies", companiesRouter);
    app.use(inventoryRouter, errorHandler);
    await new Promise<void>((resolve, reject) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
      server.once("error", reject);
    });
    const endpoint = server.address();
    assert.ok(endpoint && typeof endpoint !== "string");
    baseUrl = "http://127.0.0.1:" + endpoint.port;
  });

  after(async () => {
    if (server) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await prisma.$disconnect();
  });

  it("serializes posting against reversal and reconciles the only committed outcome", async () => {
    const f = await fixture();
    await open(f);
    const receipt = await create(f, draft(f, "RECEIPT", "2"));
    assert.equal((await post(f, receipt)).status, 200);
    const issue = await create(f, draft(f, "ISSUE", "11"));
    let competing!: Promise<Reply[]>;
    await prisma.$transaction(async tx => {
      const tenant = f.company.id;
      await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${tenant}, 18723))`;
      competing = Promise.all([
        post(f, issue), request(f.cookie, "/stock-documents/" + receipt + "/reverse", { reason: "Concurrent correction" })
      ]);
      for (let attempt = 0; attempt < 100; attempt++) {
        const [locks] = await tx.$queryRaw<{ waiting: number }[]>`
          SELECT count(*)::int AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
            AND classid::bigint = ((hashtextextended(${tenant}, 18723) >> 32) & 4294967295)
            AND objid::bigint = (hashtextextended(${tenant}, 18723) & 4294967295)`;
        if (locks.waiting === 2) return;
        await delay(20);
      }
      assert.fail("Posting and reversal must both wait on the company advisory lock");
    });
    const [posted, reversed] = await competing;
    assert.ok((posted.status === 200 && reversed.code === "REVERSAL_DEPENDENCY") ||
      (reversed.status === 201 && posted.code === "INSUFFICIENT_STOCK"), JSON.stringify({ posted, reversed }));
    const balance = await prisma.stockBalance.findFirstOrThrow({ where: { companyId: f.company.id } });
    const ledger = await prisma.stockLedgerEntry.aggregate({
      where: { companyId: f.company.id }, _sum: { signedBaseQuantity: true, signedInventoryValue: true }
    });
    assert.equal(balance.baseQuantity.toString(), posted.status === 200 ? "1" : "10");
    assert.equal(balance.baseQuantity.toString(), ledger._sum.signedBaseQuantity?.toString());
    assert.equal(balance.inventoryValue.toString(), ledger._sum.signedInventoryValue?.toString());
  });

  it("posts and reverses a full transit shipment at carrying value and rejects duplicate or foreign actions", async () => {
    const f = await fixture();
    const foreign = await fixture();
    await open(f);
    const destination = randomUUID();
    await prisma.warehouseLocation.create({ data: {
      id: destination, warehouseId: destination, companyId: f.company.id, type: "WAREHOUSE", code: "DEST", name: "Destination"
    } });
    const manifest = draft(f, "TRANSFER", "4");
    manifest.lines[0].destinationLocationId = destination;
    const dispatch = await create(f, manifest);
    const url = "/stock-documents/" + dispatch;
    const keeper = await session(f.company.id, f.roles.find(role => role.code === "STORE_KEEPER")!.id);
    assert.equal((await request(keeper, url + "/dispatch", {})).status, 403);
    assert.equal((await request(foreign.cookie, url + "/dispatch", {})).status, 409);
    const dispatchKey = randomUUID();
    const sent = await Promise.all([request(f.cookie, url + "/dispatch", {}, dispatchKey), request(f.cookie, url + "/dispatch", {}, dispatchKey)]);
    assert.deepEqual(sent.map(row=>row.status), [200,200], JSON.stringify(sent));
    assert.equal((await request(f.cookie, url + "/dispatch", {})).code, "DISPATCH_UNAVAILABLE");
    const link = await prisma.stockTransit.findFirstOrThrow({ where: { companyId: f.company.id, dispatchId: dispatch } });
    const transit = () => prisma.stockBalance.findFirstOrThrow({ where: { companyId: f.company.id, locationId: link.locationId } });
    assert.equal((await transit()).baseQuantity.toString(), "4");
    assert.equal((await transit()).inventoryValue.toString(), "8");
    const positionsResponse = await fetch(baseUrl + "/inventory/balances", { headers: { cookie: f.cookie } });
    const positions = (await positionsResponse.json()).data.balances;
    assert.equal(positions.find((row: { locationId: string }) => row.locationId === link.locationId).availableQuantity, "0");

    const newStock = draft(f, "RECEIPT", "10");
    newStock.lines[0].unitCost = "10";
    assert.equal((await post(f, await create(f, newStock))).status, 200);
    const receipt = { financialYearId: f.year.id, effectiveDate: postingDay };
    assert.equal((await request(keeper, url + "/receive", receipt)).status, 403);
    assert.equal((await request(foreign.cookie, url + "/receive", receipt)).status, 409);
    assert.equal((await request(f.cookie, url + "/receive", { ...receipt, quantity: "2" })).status, 400);
    const receiveKey = randomUUID();
    const received = await Promise.all([
      request(f.cookie, url + "/receive", receipt, receiveKey), request(f.cookie, url + "/receive", receipt, receiveKey)
    ]);
    assert.deepEqual(received.map(row=>row.status), [201,201], JSON.stringify(received));
    assert.equal(received[0].id, received[1].id);
    assert.equal((await request(f.cookie, url + "/receive", receipt)).code, "RECEIPT_UNAVAILABLE");
    const atDestination = await prisma.stockBalance.findFirstOrThrow({ where: { companyId: f.company.id, locationId: destination } });
    assert.equal(atDestination.baseQuantity.toString(), "4");
    assert.equal(atDestination.inventoryValue.toString(), "8");
    assert.equal((await transit()).baseQuantity.toString(), "0");
    assert.equal((await transit()).inventoryValue.toString(), "0");
    assert.equal((await request(f.cookie, url + "/reverse", { reason: "Out of sequence" })).code, "REVERSAL_DEPENDENCY");
    assert.equal((await request(f.cookie, "/stock-documents/" + received[0].id + "/reverse", { reason: "Undo receipt" })).status, 201);
    assert.equal((await transit()).baseQuantity.toString(), "4");
    const sums = await prisma.stockLedgerEntry.aggregate({
      where: { companyId: f.company.id, locationId: link.locationId }, _sum: { signedBaseQuantity: true, signedInventoryValue: true }
    });
    assert.equal(sums._sum.signedBaseQuantity?.toString(), "4");
    assert.equal(sums._sum.signedInventoryValue?.toString(), "8");
  });

  it("preserves a tracked FIFO receipt layer through dispatch, receipt and both reversals", async () => {
    const f = await fixture();
    assert.equal((await request(f.cookie, "/inventory/valuation-policy", { stockValuationMethod: "FIFO" }, randomUUID(), "PATCH")).status, 200);
    assert.equal((await request(f.cookie, "/items/" + f.item.id, { batchTracked: true, serialTracked: true }, randomUUID(), "PATCH")).status, 200);
    const identity = { batchNumber: "FIFO-BATCH", serialNumber: "FIFO-SERIAL" };
    const opening = draft(f, "OPENING", "1");
    const opened = await create(f, { ...opening, lines: [{ ...opening.lines[0], ...identity, unitCost: "11" }] });
    assert.equal((await post(f, opened)).status, 200);
    const root = await prisma.stockLedgerEntry.findFirstOrThrow({ where: { documentId: opened } });
    const id = randomUUID();
    await prisma.warehouseLocation.create({ data: {
      id, warehouseId: id, companyId: f.company.id, type: "WAREHOUSE", code: "FIFO-DEST", name: "FIFO Destination"
    } });
    const manifest = draft(f, "TRANSFER", "1");
    const dispatch = await create(f, { ...manifest, lines: [{ ...manifest.lines[0], ...identity, destinationLocationId: id }] });
    const url = "/stock-documents/" + dispatch;
    assert.equal((await request(f.cookie, url + "/dispatch", {})).status, 200);
    const receipt = await request(f.cookie, url + "/receive", { financialYearId: f.year.id, effectiveDate: postingDay });
    assert.equal(receipt.status, 201);
    const destination = await prisma.stockLedgerEntry.findFirstOrThrow({
      where: { documentId: receipt.id, locationId: id }, include: { fifoAllocations: true }
    });
    assert.equal(destination.signedInventoryValue.toString(), "11");
    assert.deepEqual(destination.fifoAllocations.map(row=>row.originId), [root.id]);
    assert.equal((await request(f.cookie, "/stock-documents/" + receipt.id + "/reverse", { reason: "Undo FIFO receipt" })).status, 201);
    assert.equal((await request(f.cookie, url + "/reverse", { reason: "Undo FIFO dispatch" })).status, 201);
    const original = await prisma.stockBalance.findFirstOrThrow({ where: { companyId: f.company.id, locationId: f.warehouse.id } });
    assert.deepEqual([original.baseQuantity.toString(), original.inventoryValue.toString()], ["1", "11"]);
  });

  it("retains damaged and rejected positions and excludes them from issues and reorder availability", async () => {
    const f = await fixture();
    await open(f);
    for (const stockCondition of ["DAMAGED","REJECTED"] as const) {
      const id = randomUUID();
      await prisma.warehouseLocation.create({ data: {
        id, warehouseId: id, companyId: f.company.id, type: "WAREHOUSE", code: stockCondition, name: stockCondition, stockCondition
      } });
      const transfer = draft(f, "TRANSFER", "2");
      transfer.lines[0].destinationLocationId = id;
      assert.equal((await post(f, await create(f, transfer))).status, 200);
      assert.equal((await post(f, await create(f, draft(f, "ISSUE", "1", postingDay, id)))).code, "STOCK_CONDITION");
      const read = await fetch(baseUrl + "/inventory/balances?locationId=" + id, { headers: { cookie: f.cookie } });
      const row = (await read.json()).data.balances[0];
      assert.equal(row.closingQuantity, "2");
      assert.equal(row.availableQuantity, "0");
      assert.equal(row.inventoryValue, "4");
      assert.equal(row[stockCondition === "DAMAGED" ? "damagedQuantity" : "rejectedQuantity"], "2");
    }
    const report = await fetch(baseUrl + "/inventory/reorder", { headers: { cookie: f.cookie } });
    assert.equal((await report.json()).data.rows[0].availableQuantity, "6");
  });

  it("verifies matching physical counts without ledger rows and reports dated balances and weighted age", async () => {
    const f = await fixture();
    await open(f);
    const count = {
      ...draft(f, "ADJUSTMENT", "1"), movementKind: "PHYSICAL_COUNT", reason: "Verified matching count",
      referenceNumber: "VERIFY-COUNT", lines: [{ ...draft(f, "ADJUSTMENT", "1").lines[0], quantity: undefined, physicalQuantity: "10" }]
    };
    const id = await create(f, count);
    assert.equal((await post(f, id)).status, 200);
    assert.equal(await prisma.stockLedgerEntry.count({ where: { documentId: id } }), 0);
    assert.equal((await request(f.cookie, "/stock-documents/" + id + "/reverse", { reason: "No movement" })).code, "REVERSAL_UNSUPPORTED");
    const read = async (report: string) => {
      const result = await fetch(baseUrl + "/inventory/reports/" + report, { headers: { cookie: f.cookie } });
      assert.equal(result.status, 200, report);
      return (await result.json()).data;
    };
    const countReport = await read("physical-counts?search=VERIFY-COUNT");
    assert.equal(countReport.rows[0].quantity, "0");
    assert.ok(countReport.rows[0].verifiedBy);
    const next = draft(f, "RECEIPT", "5", "2026-01-03");
    next.lines[0].unitCost = "4";
    assert.equal((await post(f, await create(f, next))).status, 200);
    assert.equal((await post(f, await create(f, draft(f, "ISSUE", "12", "2026-01-04")))).status, 200);
    const exact = await read("historical-balances?to=2026-01-03&itemId=" + f.item.id + "&warehouseId=" + f.warehouse.id);
    assert.equal(Number(exact.rows[0].quantity), 15);
    assert.equal(Number(exact.rows[0].value), 40);
    const range = await read("historical-balances?from=2026-01-03&to=2026-01-03");
    assert.equal(Number(range.rows[0].openingQuantity), 10);
    assert.equal(Number(range.rows[0].inward), 5);
    const age = await read("weighted-ageing?to=2026-01-04&itemId=" + f.item.id);
    assert.equal(age.total, 1);
    assert.equal(age.rows[0].ageDays, 1);
    assert.equal(Number(age.rows[0].quantity), 3);
    for (const name of ["historical-balances", "weighted-ageing", "physical-counts", "batches", "movement"]) {
      assert.equal((await read(name + "?warehouseId=unrelated&itemId=" + f.item.id)).total, 0);
    }
  });

  it("uses active reservations for balances, reorder availability and posting", async () => {
    const f = await fixture();
    await open(f);
    const reservations = "/inventory/reservations";
    const params = { itemId: f.item.id, locationId: f.warehouse.id, quantity: "7", reference: "TEST-HOLD-1" };
    const hold = await fetch(baseUrl + reservations, {
      method: "POST", headers: { cookie: f.cookie, "Content-Type": "application/json", "X-Stock-Company": f.company.id },
      body: JSON.stringify(params)
    });
    assert.equal(hold.status, 201);
    const reservationId = (await hold.json()).data.reservation.id;
    assert.equal((await request(f.cookie, reservations, { ...params, reference: "TEST-HOLD-2" })).code, "INSUFFICIENT_AVAILABLE_STOCK");
    const read = async (path: string) => {
      const reply = await fetch(baseUrl + path, { headers: { cookie: f.cookie } });
      assert.equal(reply.status, 200);
      return (await reply.json()).data;
    };
    const { balances: [balance] } = await read("/inventory/balances");
    assert.equal(balance.openingQuantity, "10");
    assert.equal(balance.reservedQuantity, "7");
    assert.equal(balance.availableQuantity, "3");
    const { rows: [reorder] } = await read("/inventory/reorder");
    assert.equal(reorder.availableQuantity, "3");

    const issue = await create(f, draft(f, "ISSUE", "4"));
    assert.equal((await post(f, issue)).code, "INSUFFICIENT_AVAILABLE_STOCK");
    assert.equal(await prisma.stockLedgerEntry.count({ where: { companyId: f.company.id } }), 1);
    assert.equal((await request(f.cookie, reservations + "/" + reservationId + "/release", {})).status, 200);
    assert.equal((await post(f, issue)).status, 200);
  });

  it("calculates weighted-average issues and denies posting and reversal to a draft-only role", async () => {
    const f = await fixture();
    await open(f);
    const newer = draft(f, "RECEIPT", "10");
    newer.lines[0].unitCost = "4";
    const role = f.roles.find(row => row.code === "STORE_KEEPER")!;
    const keeper = await session(f.company.id, role.id);
    const receipt = await request(keeper, "/stock-documents", newer);
    assert.equal(receipt.status, 201);
    assert.equal((await request(keeper, "/stock-documents/" + receipt.id + "/post", {})).status, 403);
    assert.equal((await post(f, receipt.id!)).status, 200);
    assert.equal((await request(keeper, "/stock-documents/" + receipt.id + "/reverse", { reason: "Unauthorized" })).status, 403);
    const issue = await create(f, draft(f, "ISSUE", "5"));
    assert.equal((await post(f, issue)).status, 200);
    const movement = await prisma.stockLedgerEntry.findFirstOrThrow({ where: { documentId: issue } });
    assert.equal(movement.valuationMethod, "WEIGHTED_AVERAGE");
    assert.equal(movement.unitCost.toString(), "3");
    assert.equal(movement.signedInventoryValue.toString(), "-15");
  });

  it("calculates reorder recommendations from posted balances and applies warehouse overrides", async () => {
    const f = await fixture();
    await open(f);
    const policy = {
      itemId: f.item.id, minimumStock: "5", maximumStock: "30", reorderLevel: "12",
      reorderQuantity: "6", safetyStock: "3", leadTimeDays: 7
    };
    const endpoint = "/inventory/reorder";
    assert.equal((await request(f.cookie, endpoint, policy, randomUUID(), "PATCH")).status, 200);
    const row = async (suffix = "") => {
      const response = await fetch(baseUrl + endpoint + suffix, { headers: { cookie: f.cookie } });
      assert.equal(response.status, 200);
      return (await response.json()).data.rows[0];
    };
    assert.equal((await row()).status, "LOW_STOCK");
    assert.equal((await row()).recommendedQuantity, "6");
    assert.equal((await request(f.cookie, endpoint, { ...policy, warehouseId: f.warehouse.id, reorderLevel: "6" }, randomUUID(), "PATCH")).status, 200);
    assert.equal((await row("?warehouseId=" + f.warehouse.id)).status, "OK");
    assert.equal((await row("?warehouseId=" + f.warehouse.id)).policyScope, "WAREHOUSE");
    const draftIssue = await create(f, draft(f, "ISSUE", "10"));
    assert.equal((await row()).availableQuantity, "10");
    assert.equal((await post(f, draftIssue)).status, 200);
    assert.equal((await row()).status, "OUT_OF_STOCK");
  });

  it("validates batch expiry and serial location and supports tracked transfers and returns", async () => {
    const f = await fixture();
    assert.equal((await request(f.cookie, "/inventory/valuation-policy", { stockValuationMethod: "FIFO" }, randomUUID(), "PATCH")).status, 200);
    assert.equal((await request(f.cookie, "/items/" + f.item.id, { batchTracked: true, serialTracked: true }, randomUUID(), "PATCH")).status, 200);
    const destination = randomUUID();
    await prisma.warehouseLocation.create({ data: {
      id: destination, warehouseId: destination, companyId: f.company.id, type: "WAREHOUSE", code: "DEST", name: "Destination"
    } });

    const tracked = (type: string, batchNumber: string, serialNumber: string, options: {
      locationId?: string; destinationLocationId?: string; expiresOn?: string; movementKind?: string; unitCost?: string
    } = {}) => {
      const body = draft(f, type, "1", postingDay, options.locationId);
      return { ...body, movementKind: options.movementKind, lines: [{
        ...body.lines[0], batchNumber, serialNumber, expiresOn: options.expiresOn,
        destinationLocationId: options.destinationLocationId, unitCost: options.unitCost ?? "2"
      }] };
    };
    const opening = tracked("OPENING", "fresh", "S-1", { expiresOn: "2099-01-01" });
    opening.lines.push(tracked("OPENING", "expired", "S-2", { expiresOn: "2025-12-30" }).lines[0]);
    assert.equal((await post(f, await create(f, opening))).status, 200);
    assert.equal((await post(f, await create(f, tracked("RECEIPT", "fresh", "S-1")))).code, "STOCK_TRACKING_CONFLICT");
    assert.equal((await post(f, await create(f, tracked("ISSUE", "expired", "S-2")))).code, "STOCK_TRACKING_CONFLICT");
    assert.equal((await post(f, await create(f, tracked("ISSUE", "fresh", "S-2")))).code, "STOCK_TRACKING_CONFLICT");

    const transfer = await create(f, tracked("TRANSFER", "fresh", "S-1", { destinationLocationId: destination }));
    assert.equal((await post(f, transfer)).status, 200);
    const issue = await create(f, tracked("ISSUE", "fresh", "S-1", { locationId: destination }));
    assert.equal((await post(f, issue)).status, 200);
    const returned = await create(f, tracked("RECEIPT", "fresh", "S-1", { movementKind: "CUSTOMER_RETURN", unitCost: "3" }));
    assert.equal((await post(f, returned)).status, 200);

    const report = async (path: string) => {
      const response = await fetch(baseUrl + path, { headers: { cookie: f.cookie } });
      assert.equal(response.status, 200, path);
      return (await response.json()).data;
    };
    const serials = await report("/inventory/serials?search=S-1");
    assert.equal(serials.total, 1);
    assert.equal(serials.rows[0].locationId, f.warehouse.id);
    assert.equal(serials.rows[0].available, true);
    const expired = await report("/inventory/expiry");
    assert.equal(expired.total, 1);
    assert.equal(expired.rows[0].batchNumber, "expired");
    assert.equal(expired.rows[0].status, "EXPIRED");
    const batches = await report("/inventory/batches?search=fresh");
    assert.equal(Number(batches.rows[0].availableQuantity), 1);
    assert.equal(Number(batches.rows[0].stockValue), 3);
    const ledger = await report("/inventory/ledger?serialNumber=S-1&pageSize=2");
    assert.equal(ledger.total, 5);
    assert.equal(ledger.entries.length, 2);
    const ageing = await report("/inventory/reports/fifo-ageing?to=2026-01-02");
    assert.equal(ageing.total, 2);
    assert.equal(ageing.rows.find((row: { batchNumber: string }) => row.batchNumber === "fresh").value, "3.00");
    const movementReport = await report("/inventory/reports/issues?serialNumber=S-1");
    assert.equal(movementReport.total, 1);
    assert.equal(movementReport.rows[0].quantity, "-1");
    const projections = await prisma.stockBalance.findMany({ where: { companyId: f.company.id, baseQuantity: { gt: 0 } } });
    assert.equal(projections.length, 1);
    assert.equal(projections[0].baseQuantity.toString(), "2");
    assert.equal(projections[0].inventoryValue.toString(), "5");

    const nearExpiry = new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10);
    const nearReceipt = tracked("RECEIPT", "near expiry", "S-3", { expiresOn: nearExpiry });
    assert.equal((await post(f, await create(f, nearReceipt))).status, 200);
    const near = await report("/inventory/expiry?search=near%20expiry");
    assert.equal(near.rows[0].status, "NEAR_EXPIRY");

    const lostSerial = tracked("ADJUSTMENT", "fresh", "S-1");
    const correction = await create(f, {
      ...lostSerial, movementKind: "PHYSICAL_COUNT", reason: "Missing serial from count",
      lines: [{ ...lostSerial.lines[0], quantity: undefined, physicalQuantity: "0" }]
    });
    assert.equal((await post(f, correction)).status, 200);
    const afterCount = await report("/inventory/serials?search=S-1");
    assert.equal(afterCount.rows[0].available, false);
    const countDetails = await report("/inventory/reports/physical-counts?serialNumber=S-1");
    assert.equal(countDetails.rows[0].systemQuantity, "1");
    assert.equal(countDetails.rows[0].physicalQuantity, "0");
  });

  it("consumes FIFO receipt layers, preserves their age across transfer, and restores allocations on reversal", async () => {
    const f = await fixture();
    const policy = { stockValuationMethod: "FIFO" };
    assert.equal((await request(f.cookie, "/inventory/valuation-policy", policy, randomUUID(), "PATCH")).status, 200);
    await open(f);
    assert.equal((await request(f.cookie, "/inventory/valuation-policy",
      { stockValuationMethod: "WEIGHTED_AVERAGE" }, randomUUID(), "PATCH")).code, "VALUATION_METHOD_LOCKED");
    const destination = randomUUID();
    await prisma.warehouseLocation.create({ data: {
      id: destination, warehouseId: destination, companyId: f.company.id, type: "WAREHOUSE", code: "DEST", name: "Destination"
    } });

    const receipt = draft(f, "RECEIPT", "5");
    receipt.lines[0].unitCost = "4";
    assert.equal((await post(f, await create(f, receipt))).status, 200);
    const newer = draft(f, "RECEIPT", "4", postingDay, destination);
    newer.lines[0].unitCost = "9";
    assert.equal((await post(f, await create(f, newer))).status, 200);
    const transfer = draft(f, "TRANSFER", "12");
    transfer.lines[0].destinationLocationId = destination;
    const transferId = await create(f, transfer);
    assert.equal((await post(f, transferId)).status, 200);
    const legs = await prisma.stockLedgerEntry.findMany({
      where: { documentId: transferId }, include: { fifoAllocations: true }, orderBy: { signedBaseQuantity: "asc" }
    });
    assert.deepEqual(legs.map(leg => leg.signedInventoryValue.toString()), ["-28", "28"]);
    assert.deepEqual(legs.map(leg => leg.fifoAllocations.length), [2, 2]);

    const issueId = await create(f, draft(f, "ISSUE", "11", postingDay, destination));
    assert.equal((await post(f, issueId)).status, 200);
    const issue = await prisma.stockLedgerEntry.findFirstOrThrow({ where: { documentId: issueId } });
    assert.equal(issue.valuationMethod, "FIFO");
    assert.equal(issue.signedInventoryValue.toString(), "-24");
    for (const id of [issueId, transferId]) {
      assert.equal((await request(f.cookie, "/stock-documents/" + id + "/reverse", { reason: "Undo test movement" })).status, 201);
    }
    const balances = await prisma.stockBalance.findMany({ where: { companyId: f.company.id } });
    assert.equal(balances.find(row => row.locationId === f.warehouse.id)?.inventoryValue.toString(), "40");
    assert.equal(balances.find(row => row.locationId === destination)?.inventoryValue.toString(), "36");
    const reissue = await create(f, draft(f, "ISSUE", "11"));
    assert.equal((await post(f, reissue)).status, 200);
    const repeated = await prisma.stockLedgerEntry.findFirstOrThrow({ where: { documentId: reissue } });
    assert.equal(repeated.signedInventoryValue.toString(), "-24");
  });

  it("derives physical count differences, rejects stale counts, and reverses the posted correction", async () => {
    const f = await fixture();
    await open(f);
    const expected = { companyId: f.company.id, itemId: f.item.id, locationId: f.warehouse.id };
    const balance = () => prisma.stockBalance.findUniqueOrThrow({ where: { companyId_itemId_locationId: expected } });
    const body = {
      ...draft(f, "ADJUSTMENT", "2"), movementKind: "PHYSICAL_COUNT", reason: "Cycle count",
      referenceType: "COUNT", referenceId: randomUUID(), referenceNumber: "COUNT-01",
      lines: [{ ...draft(f, "ADJUSTMENT", "2").lines[0], quantity: undefined, physicalQuantity: "8" }]
    };

    const count = await create(f, body);
    assert.equal((await balance()).baseQuantity.toString(), "10");
    const receipt = await create(f, draft(f, "RECEIPT", "2"));
    assert.equal((await post(f, receipt)).status, 200);
    assert.equal((await post(f, count)).code, "STALE_PHYSICAL_COUNT");
    assert.equal((await balance()).baseQuantity.toString(), "12");

    const saved = await request(f.cookie, "/stock-documents/" + count, body, randomUUID(), "PATCH");
    assert.equal(saved.status, 200);
    assert.equal((await post(f, count)).status, 200);
    const line = await prisma.stockDocumentLine.findFirstOrThrow({ where: { ...expected, documentId: count } });
    assert.equal(line.systemQuantity?.toString(), "12");
    assert.equal(line.physicalQuantity?.toString(), "8");
    assert.equal(line.baseQuantity.toString(), "-4");
    assert.equal((await balance()).baseQuantity.toString(), "8");
    assert.equal((await request(f.cookie, "/stock-documents/" + count + "/reverse", { reason: "Recount" })).status, 201);
    assert.equal((await balance()).baseQuantity.toString(), "12");
    assert.equal((await balance()).inventoryValue.toString(), "24");
  });

  it("serializes two competing issues and commits only one movement", async () => {
    const f = await fixture();
    await open(f);
    const [first, second] = await Promise.all([
      create(f, draft(f, "ISSUE", "7")), create(f, draft(f, "ISSUE", "7"))
    ]);
    let competing!: Promise<Reply[]>;
    await prisma.$transaction(async tx => {
      const companyId = f.company.id;
      await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${companyId}, 18723))`;
      competing = Promise.all([post(f, first), post(f, second)]);
      for (let attempt = 0; attempt < 100; attempt++) {
        const [result] = await tx.$queryRaw<{ waiting: number }[]>`
          SELECT count(*)::int AS waiting FROM pg_locks
          WHERE locktype = 'advisory' AND NOT granted
            AND classid::bigint = ((hashtextextended(${companyId}, 18723) >> 32) & 4294967295)
            AND objid::bigint = (hashtextextended(${companyId}, 18723) & 4294967295)`;
        if (result.waiting === 2) return;
        await delay(20);
      }
      assert.fail("Both HTTP requests must wait on the same PostgreSQL lock");
    });
    const results = await competing;
    assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
    assert.equal(results.find(result => result.status === 409)?.code, "INSUFFICIENT_STOCK");
    const balances = await prisma.stockBalance.findMany({ where: { companyId: f.company.id } });
    assert.equal(balances.length, 1);
    assert.equal(balances[0].baseQuantity.toString(), "3");
    assert.equal(balances[0].inventoryValue.toString(), "6");
    assert.equal(await prisma.stockLedgerEntry.count({ where: { companyId: f.company.id } }), 2);
    assert.equal(await prisma.auditEvent.count({ where: { companyId: f.company.id, action: "inventory.document_posted" } }), 2);
  });

  it("replays simultaneous creates and posts and rejects a changed payload", async () => {
    const f = await fixture();
    const key = randomUUID();
    const body = draft(f, "OPENING", "10");
    const switched = await request(f.cookie, "/stock-documents", body, key, "POST", "previous-company");
    assert.equal(switched.code, "COMPANY_CHANGED");
    const [first, replay] = await Promise.all([
      request(f.cookie, "/stock-documents", body, key), request(f.cookie, "/stock-documents", body, key)
    ]);
    assert.equal(first.status, 201);
    assert.deepEqual(first, replay);
    assert.equal((await request(f.cookie, "/stock-documents", draft(f, "OPENING", "11"), key)).code, "IDEMPOTENCY_CONFLICT");
    const results = await Promise.all([post(f, first.id!, key), post(f, first.id!, key)]);
    assert.deepEqual(results.map(result => result.status), [200, 200]);
    assert.equal((await request(f.cookie, "/stock-documents/" + first.id + "/post", { changed: true }, key)).code, "IDEMPOTENCY_CONFLICT");
    assert.equal(await prisma.stockDocument.count({ where: { companyId: f.company.id } }), 1);
    assert.equal(await prisma.stockLedgerEntry.count({ where: { companyId: f.company.id } }), 1);
  });

  it("requires binding and keys, then replays committed mutations after their HTTP responses are lost", async () => {
    const f = await fixture();
    await open(f);
    const createPath = "/stock-documents";
    const body = draft(f, "RECEIPT", "2");
    for (const path of [createPath, createPath + "/missing/post", createPath + "/missing/reverse"]) {
      const payload = path.endsWith("/reverse") ? { reason: "Verify binding" } : body;
      assert.equal((await request(f.cookie, path, payload, randomUUID(), "POST", null)).code, "COMPANY_REQUIRED");
      assert.equal((await request(f.cookie, path, payload, null)).status, 400);
    }
    const count = () => prisma.stockIdempotencyRecord.count({ where: { companyId: f.company.id } });
    const initialCount = await count();
    const lost = (path: string, payload: unknown, key: string) =>
      assert.rejects(request(f.cookie, path, payload, key, "POST", f.company.id, true), /fetch failed/);
    const createKey = randomUUID();
    await lost(createPath, body, createKey);
    const created = await request(f.cookie, createPath, body, createKey);
    assert.equal(created.status, 201);
    const postPath = `${createPath}/${created.id}/post`;
    const postKey = randomUUID();
    await lost(postPath, {}, postKey);
    assert.equal((await request(f.cookie, postPath, {}, postKey)).id, created.id);
    assert.equal((await request(f.cookie, createPath, body, createKey)).documentStatus, "DRAFT");
    const reversePath = `${createPath}/${created.id}/reverse`;
    const reason = { reason: "Correct receipt" };
    const reverseKey = randomUUID();
    await lost(reversePath, reason, reverseKey);
    assert.equal((await prisma.stockDocument.findUniqueOrThrow({ where: { id: created.id } })).status, "REVERSED");
    assert.equal((await request(f.cookie, reversePath, reason, reverseKey)).status, 201);
    assert.equal((await request(f.cookie, postPath, {}, postKey)).documentStatus, "POSTED");
    assert.equal((await request(f.cookie, reversePath, { reason: "Other reason" }, reverseKey)).status, 409);
    assert.equal(await count(), initialCount + 3);
    assert.equal(await prisma.stockLedgerEntry.count({ where: { companyId: f.company.id } }), 3);
  });

  it("rolls back the claim and audit event when a deferred posting guard rejects commit", async () => {
    const f = await fixture();
    const id = await create(f, draft(f, "OPENING", "10"));
    const key = randomUUID();
    const auditAction = "test.posting_before_deferred_failure";
    let writesCompleted = false;
    await assert.rejects(prisma.$transaction(async tx => {
      await tx.stockDocument.update({ where: { id }, data: { status: "POSTED", postedAt: new Date(), postedByUserId: "test" } });
      await rememberStockDocument(tx, f.company.id, "post", key, stockRequestHash({ id, body: {} }), id);
      await tx.auditEvent.create({ data: { companyId: f.company.id, action: auditAction,
        targetType: "StockDocument", targetId: id, outcome: "SUCCESS" } });
      writesCompleted = true;
    }));
    assert.equal(writesCompleted, true);
    assert.equal((await prisma.stockDocument.findUniqueOrThrow({ where: { id } })).status, "DRAFT");
    assert.equal(await prisma.stockIdempotencyRecord.count({ where: { companyId: f.company.id, key } }), 0);
    assert.equal(await prisma.auditEvent.count({ where: { companyId: f.company.id, action: auditAction } }), 0);
    assert.equal((await post(f, id, key)).status, 200);
  });

  it("coordinates close with posting and prohibits a concurrent base-unit change", async () => {
    const f = await fixture();
    await open(f);
    const alternative = await prisma.unitOfMeasure.create({ data: { companyId: f.company.id, code: "BOX", name: "Box", symbol: "box" } });
    const id = await create(f, draft(f, "ISSUE", "2"));
    const [closing, posting, edit] = await Promise.all([
      request(f.cookie, "/financial-years/" + f.year.id + "/close", {}),
      post(f, id),
      request(f.cookie, "/items/" + f.item.id, { baseUnitId: alternative.id }, undefined, "PATCH")
    ]);
    assert.equal(closing.status, 200);
    assert.equal(edit.code, "BASE_UNIT_IMMUTABLE");
    assert.ok(posting.status === 200 || posting.code === "PERIOD_CLOSED");
    const document = await prisma.stockDocument.findUniqueOrThrow({ where: { id } });
    assert.equal(document.status, posting.status === 200 ? "POSTED" : "DRAFT");
  });

  it("validates item codes and references and keeps location edits company scoped", async () => {
    const f = await fixture();
    const other = await fixture();
    const createItem = { code: f.item.code, name: "Duplicate", baseUnitId: f.unit.id };
    assert.equal((await request(f.cookie, "/items", createItem)).status, 409);
    assert.equal((await request(f.cookie, "/items", { ...createItem, code: "SAME-SKU" })).status, 201);
    assert.equal((await request(other.cookie, "/items", { ...createItem, baseUnitId: other.unit.id, code: "SAME-SKU" })).status, 201);
    const itemPath = "/items/" + f.item.id;
    assert.equal((await request(f.cookie, "/item-categories", { code: "PARENT", name: "Parent" })).status, 201);
    const parent = await prisma.itemCategory.findFirstOrThrow({ where: { companyId: f.company.id, code: "PARENT" } });
    assert.equal((await request(f.cookie, "/item-categories", { code: "CHILD", name: "Child", parentId: parent.id })).status, 201);
    const child = await prisma.itemCategory.findFirstOrThrow({ where: { companyId: f.company.id, code: "CHILD" } });
    assert.equal((await request(f.cookie, "/item-categories/" + parent.id, { parentId: child.id }, null, "PATCH")).code, "CATEGORY_CYCLE");
    const category = await prisma.itemCategory.create({ data: { companyId: f.company.id, code: "INACTIVE", name: "Inactive", active: false } });
    assert.equal((await request(f.cookie, itemPath, { categoryId: category.id }, null, "PATCH")).status, 400);
    assert.equal((await request(f.cookie, itemPath, { reorderLevel: "-1" }, null, "PATCH")).status, 400);
    assert.equal((await request(f.cookie, itemPath, { active: false }, null, "PATCH")).status, 200);
    assert.equal((await request(f.cookie, itemPath, { active: true, name: "Edited item" }, null, "PATCH")).status, 200);
    assert.equal((await request(other.cookie, itemPath)).status, 404);

    const root = "/warehouses/" + f.warehouse.id + "/locations";
    assert.equal((await request(f.cookie, root, { parentId: other.warehouse.id, type: "RACK", code: "R1", name: "Rack" })).status, 400);
    assert.equal((await request(f.cookie, root, { parentId: f.warehouse.id, type: "RACK", code: "R1", name: "Rack" })).status, 201);
    const rack = await prisma.warehouseLocation.findFirstOrThrow({ where: { companyId: f.company.id, type: "RACK" } });
    const path = "/locations/" + rack.id;
    assert.equal((await request(other.cookie, path, { name: "Wrong company" }, null, "PATCH")).status, 404);
    assert.equal((await request(f.cookie, path, { name: "Edited rack", active: false }, null, "PATCH")).status, 200);
    assert.equal((await request(f.cookie, path, { active: true }, null, "PATCH")).status, 200);
    assert.equal((await prisma.warehouseLocation.findUniqueOrThrow({ where: { id: rack.id } })).name, "Edited rack");
  });

  it("rejects overlapping periods and separates closing and reopening authority", async () => {
    const f = await fixture();
    const adminRole = await prisma.companyRole.findFirstOrThrow({ where: { companyId: f.company.id, code: "COMPANY_ADMIN" } });
    const secondCookie = await session(f.company.id, adminRole.id);
    const years = "/financial-years";
    assert.equal((await request(f.cookie, years, { code: "OVERLAP", startDate: oldDay, endDate: postingDay })).code, "FINANCIAL_YEAR_OVERLAP");
    const path = years + "/" + f.year.id;
    const id = await create(f, draft(f, "OPENING", "10"));
    assert.equal((await request(f.cookie, path + "/close", {})).status, 200);
    assert.equal((await post(f, id)).code, "PERIOD_CLOSED");
    assert.equal((await request(secondCookie, path + "/reopen", { reason: "Review" })).status, 403);
    const permission = await prisma.permission.findUniqueOrThrow({ where: { key: "finance.period_reopen" } });
    await prisma.rolePermission.create({ data: { roleId: adminRole.id, permissionId: permission.id } });
    assert.equal((await request(f.cookie, path + "/reopen", { reason: "Review" })).code, "SECOND_APPROVER_REQUIRED");
    assert.equal((await request(secondCookie, path + "/reopen", { reason: "Review" })).status, 200);
    assert.equal((await post(f, id)).status, 200);
  });

  it("edits opening drafts without affecting stock and rejects edits after posting", async () => {
    const f = await fixture();
    const id = await create(f, draft(f, "OPENING", "10"));
    const path = "/stock-documents/" + id;
    const key = randomUUID();
    const revised = draft(f, "OPENING", "12");
    assert.equal((await request(f.cookie, path, revised, null, "PATCH")).status, 400);
    assert.equal((await request(f.cookie, path, revised, key, "PATCH", null)).code, "COMPANY_REQUIRED");
    assert.equal((await request(f.cookie, path, revised, key, "PATCH")).status, 200);
    assert.equal((await request(f.cookie, path, draft(f, "OPENING", "13"), key, "PATCH")).status, 409);
    assert.equal(await prisma.stockBalance.count({ where: { companyId: f.company.id } }), 0);
    assert.equal((await post(f, id)).status, 200);
    assert.equal((await request(f.cookie, path, revised, key, "PATCH")).status, 200);
    assert.equal((await request(f.cookie, path, revised, randomUUID(), "PATCH")).status, 404);
    assert.equal((await prisma.stockBalance.findFirstOrThrow({ where: { companyId: f.company.id } })).baseQuantity.toString(), "12");
  });

  it("serializes company archive ahead of a waiting post and revalidates active company", async () => {
    const f = await fixture();
    await open(f);
    const id = await create(f, draft(f, "RECEIPT", "2"));
    let acquired!: () => void;
    let release!: () => void;
    const ready = new Promise<void>(resolve => { acquired = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    const holder = prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${f.company.id}, 18723))`;
      acquired();
      await released;
    });
    async function waitForWaiters(total: number) {
      for (let attempt = 0; attempt < 100; attempt++) {
        const [row] = await prisma.$queryRaw<{ waiting: number }[]>`
          SELECT count(*)::int AS waiting FROM pg_locks
          WHERE locktype = 'advisory' AND NOT granted
            AND classid::bigint = (hashtextextended(${f.company.id}, 18723) >> 32) & 4294967295
            AND objid::bigint = hashtextextended(${f.company.id}, 18723) & 4294967295`;
        if (row.waiting >= total) return;
        await delay(10);
      }
      assert.fail(`Expected ${total} company lock waiters`);
    }
    await ready;
    const archive = request(f.cookie, "/companies/" + f.company.id + "/archive", {});
    let posting: Promise<Reply> | undefined;
    try {
      await waitForWaiters(1);
      posting = post(f, id);
      await waitForWaiters(2);
    } finally {
      release();
      await holder;
    }
    assert.equal((await archive).status, 200);
    assert.equal((await posting)?.code, "COMPANY_CHANGED");
    assert.equal((await prisma.stockDocument.findUniqueOrThrow({ where: { id } })).status, "DRAFT");
    assert.equal(await prisma.stockLedgerEntry.count({ where: { documentId: id } }), 0);
  });

  it("posts signed adjustments, keeps failed drafts unchanged, and reconciles balances", async () => {
    const f = await fixture();
    await open(f);
    const add = await create(f, { ...draft(f, "ADJUSTMENT", "4"), reason: "Count increase" });
    const remove = await create(f, { ...draft(f, "ADJUSTMENT", "-3"), reason: "Count decrease" });
    const invalid = await create(f, { ...draft(f, "ADJUSTMENT", "-25"), reason: "Insufficient stock" });
    const balance = async () => {
      const row = await prisma.stockBalance.findFirstOrThrow({ where: { companyId: f.company.id } });
      return [row.baseQuantity.toString(), row.inventoryValue.toString()];
    };
    assert.deepEqual(await balance(), ["10", "20"]);
    assert.equal((await post(f, add)).status, 200);
    assert.equal((await post(f, remove)).status, 200);
    const failedKey = randomUUID();
    assert.equal((await post(f, invalid, failedKey)).code, "INSUFFICIENT_STOCK");
    assert.deepEqual(await balance(), ["11", "22"]);
    assert.equal(await prisma.stockIdempotencyRecord.count({ where: { companyId: f.company.id, key: failedKey } }), 0);
    const failedDraft = await prisma.stockDocument.findUniqueOrThrow({ where: { id: invalid } });
    assert.equal(failedDraft.status, "DRAFT");
    assert.equal(failedDraft.postingOrder, null);
    const aggregate = await prisma.stockLedgerEntry.aggregate({
      where: { companyId: f.company.id }, _sum: { signedBaseQuantity: true, signedInventoryValue: true }
    });
    assert.deepEqual([aggregate._sum.signedBaseQuantity?.toString(), aggregate._sum.signedInventoryValue?.toString()], await balance());
  });

  it("coordinates subtree deactivation with child stock and validates ancestors", async () => {
    const f = await fixture();
    let parentId = f.warehouse.id;
    for (const type of ["RACK", "SHELF", "BIN"] as const) {
      const child = await prisma.warehouseLocation.create({ data: { companyId: f.company.id, warehouseId: f.warehouse.id,
        parentId, type, code: type, name: type } });
      parentId = child.id;
    }
    const id = await create(f, draft(f, "OPENING", "10", postingDay, parentId));
    const [posting, deactivation] = await Promise.all([
      post(f, id), request(f.cookie, "/locations/" + f.warehouse.id + "/deactivate", {})
    ]);
    assert.equal(posting.status, 200);
    assert.equal(deactivation.code, "LOCATION_IN_USE");
    await prisma.warehouseLocation.update({ where: { id: f.warehouse.id }, data: { active: false } });
    assert.equal((await request(f.cookie, "/stock-documents", draft(f, "ISSUE", "1", postingDay, parentId), randomUUID())).code, "LOCATION_INACTIVE");
  });

  it("uses ordered active dependencies, preserves exact inverses, and rejects backdating", async () => {
    const f = await fixture();
    await open(f);
    const earlier = await create(f, draft(f, "RECEIPT", "2"));
    const later = await create(f, draft(f, "ISSUE", "3"));
    assert.equal((await post(f, earlier)).status, 200);
    assert.equal((await post(f, later)).status, 200);
    const reverse = (id: string, key = randomUUID()) => request(f.cookie, "/stock-documents/" + id + "/reverse", { reason: "Fixture correction" }, key);
    assert.equal((await reverse(earlier)).code, "REVERSAL_DEPENDENCY");
    const key = randomUUID();
    const results = await Promise.all([reverse(later, key), reverse(later, key)]);
    assert.equal(results[0].status, 201);
    assert.deepEqual(results[0], results[1]);
    assert.equal((await reverse(earlier)).status, 201);
    const backdated = await create(f, draft(f, "ISSUE", "1", oldDay));
    assert.equal((await post(f, backdated)).code, "BACKDATED_STOCK");
    const balance = await prisma.stockBalance.findFirstOrThrow({ where: { companyId: f.company.id } });
    assert.equal(balance.baseQuantity.toString(), "10");
    assert.equal(balance.inventoryValue.toString(), "20");
    const documents = await prisma.stockDocument.findMany({ where: { companyId: f.company.id, postingOrder: { not: null } },
      orderBy: { postingOrder: "asc" } });
    assert.deepEqual(documents.map(row => row.type), ["OPENING","RECEIPT","ISSUE","REVERSAL","REVERSAL"]);
  });

  it("reverses a closed-period receipt on the current company business date in an open year", async () => {
    const f = await fixture();
    await prisma.company.update({ where: { id: f.company.id }, data: { timezone: "UTC" } });
    await prisma.financialYear.update({ where: { id: f.year.id }, data: {
      startDate: testDate("2000-01-01"), endDate: testDate("2000-12-31")
    } });
    const opening = await create(f, draft(f, "OPENING", "10", "2000-01-01"));
    assert.equal((await post(f, opening)).status, 200);
    const receipt = await create(f, draft(f, "RECEIPT", "2", "2000-01-02"));
    assert.equal((await post(f, receipt)).status, 200);
    assert.equal((await request(f.cookie, "/financial-years/" + f.year.id + "/close", {})).status, 200);
    const reverse = (key: string) => request(f.cookie, "/stock-documents/" + receipt + "/reverse", { reason: "Closed-period correction" }, key);
    const key = randomUUID();
    assert.equal((await reverse(key)).code, "PERIOD_CLOSED");
    const openYear = await prisma.financialYear.create({ data: { companyId: f.company.id, code: "CURRENT",
      timezone: "UTC", startDate: testDate("2001-01-01"), endDate: testDate("2099-12-31") } });
    const before = new Date().toISOString().slice(0, 10);
    const response = await reverse(key);
    assert.equal(response.status, 201);
    const reversal = await prisma.stockDocument.findUniqueOrThrow({ where: { id: response.id! } });
    assert.equal(reversal.financialYearId, openYear.id);
    assert.ok([before, new Date().toISOString().slice(0, 10)].includes(reversal.effectiveDate.toISOString().slice(0, 10)));
  });

  it("preserves transfer value and location balances through reversal", async () => {
    const f = await fixture();
    await open(f);
    const destinationId = randomUUID();
    await prisma.warehouseLocation.create({ data: { id: destinationId, warehouseId: destinationId, companyId: f.company.id,
      type: "WAREHOUSE", code: "OTHER", name: "Other" } });
    const transfer = draft(f, "TRANSFER", "4");
    const id = await create(f, { ...transfer, lines: [{ ...transfer.lines[0], destinationLocationId: destinationId }] });
    assert.equal((await post(f, id)).status, 200);
    const reverse = await request(f.cookie, "/stock-documents/" + id + "/reverse", { reason: "Undo transfer" }, randomUUID());
    assert.equal(reverse.status, 201);
    const balances = await prisma.stockBalance.findMany({ where: { companyId: f.company.id } });
    assert.equal(balances.find(balance => balance.locationId === destinationId)?.baseQuantity.toString(), "0");
    assert.equal(balances.find(balance => balance.locationId === f.warehouse.id)?.inventoryValue.toString(), "20");
    assert.equal(await prisma.stockLedgerEntry.count({ where: { companyId: f.company.id } }), 5);
  });

  it("keeps future source claims separate from client operations and detects source payload conflicts", async () => {
    const f = await fixture();
    const key = "shared-source-event";
    const body = draft(f, "OPENING", "10");
    const document = await request(f.cookie, "/stock-documents", body, key);
    assert.equal(document.status, 201);
    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${f.company.id}, 18723))`;
      const source = "source:purchase-receipt:v1";
      const requestHash = stockRequestHash({ received: 10 });
      await rememberStockDocument(tx, f.company.id, source, key, requestHash, document.id!);
      assert.equal((await replayStockDocument(tx, f.company.id, source, key, requestHash))?.id, document.id);
      assert.equal(await replayStockDocument(tx, f.company.id, "source:sales-delivery:v1", key, requestHash), null);
      await assert.rejects(replayStockDocument(tx, f.company.id, source, key, stockRequestHash({ received: 11 })),
        { code: "IDEMPOTENCY_CONFLICT" });
    });
  });

  it("rejects converted quantities that round to zero and monetary overflow", async () => {
    const f = await fixture();
    const unit = await prisma.unitOfMeasure.create({ data: { companyId: f.company.id, code: "ALT", name: "Alternate", symbol: "alt" } });
    await prisma.itemUnitConversion.create({ data: { companyId: f.company.id, itemId: f.item.id,
      unitId: unit.id, factorToBase: "0.000001", effectiveFrom: testDate(oldDay) } });
    const tiny = draft(f,"OPENING","0.000001");
    assert.equal((await request(f.cookie,"/stock-documents",{...tiny,lines:[{...tiny.lines[0],unitId:unit.id}]})).status,400);
    const large = draft(f,"OPENING","99999999999999");
    assert.equal((await request(f.cookie,"/stock-documents",{...large,lines:[{...large.lines[0],unitCost:"999999999999"}]})).code,"DECIMAL_RANGE");
    assert.equal(await prisma.stockDocument.count({where:{companyId:f.company.id}}),0);
  });

  it("grants new company access without automatically granting sensitive permissions", async () => {
    const f = await fixture();
    assert.equal((await request(f.cookie, "/items")).status, 200);
    assert.equal((await request(f.cookie, "/inventory/reconciliation")).status, 403);
    const keeper = await prisma.companyRole.findUniqueOrThrow({ where: { companyId_code: { companyId: f.company.id, code: "STORE_KEEPER" } } });
    const cookie = await session(f.company.id, keeper.id);
    assert.equal((await request(cookie, "/items")).status, 200);
    assert.equal((await request(cookie, "/stock-documents", { ...draft(f, "ADJUSTMENT", "1"), reason: "Count" })).status, 403);
  });

  it("grants pre-existing system roles access after migration without changing custom roles",
    { skip: process.env.STOCKERP_VERIFY_UPGRADE !== "1" }, async () => {
      const prior = await prisma.stockDocument.findUniqueOrThrow({ where: { id: "phase2-legacy-document" }, include: { ledgerEntries: true } });
      const tied = await prisma.stockDocument.findUniqueOrThrow({ where: { id: "phase2-legacy-document-tie" } });
      const legacyDraft = await prisma.stockDocument.findUniqueOrThrow({ where: { id: "phase2-legacy-draft" } });
      assert.ok(prior.postingOrder);
      assert.equal(tied.postingOrder, prior.postingOrder + 1);
      assert.ok(tied.effectiveDate < prior.effectiveDate);
      assert.equal(legacyDraft.postingOrder, null);
      assert.equal(prior.ledgerEntries.length, 1);
      assert.equal(prior.ledgerEntries[0].signedInventoryValue.toString(), "8");
      const cookie = await session("phase2-upgrade-company", "phase2-upgrade-admin");
      const keeper = await session("phase2-upgrade-company", "phase2-upgrade-keeper");
      const custom = await session("phase2-upgrade-company", "phase2-upgrade-custom");
      assert.equal((await request(cookie, "/items")).status, 200);
      assert.equal((await request(keeper, "/items")).status, 200);
      assert.equal((await request(custom, "/items")).status, 403);
      assert.equal((await request(cookie, "/inventory/reconciliation")).status, 403);

      const companyId = "phase2-upgrade-company";
      const postKey = "phase2-legacy-post-key";
      const claim = await prisma.stockIdempotencyRecord.findUniqueOrThrow({
        where: { companyId_operation_key: { companyId, operation: "post", key: postKey } }
      });
      assert.equal(claim.resultSnapshot, null);
      assert.equal(claim.requestHash, stockRequestHash({ id: tied.id, body: {} }));
      assert.deepEqual(await request(cookie, "/stock-documents/" + tied.id + "/post", {}, postKey), {
        status: 200, id: tied.id, code: undefined, documentStatus: "POSTED"
      });
      const reversePath = "/stock-documents/" + tied.id + "/reverse";
      const reason = "Reverse the latest legacy receipt";
      const reversal = await request(cookie, reversePath, { reason });
      assert.equal(reversal.status, 201, JSON.stringify(reversal));
      assert.ok(reversal.id);
      const historicalPath = "/stock-documents/phase2-legacy-reversed/reverse";
      const historicalKey = "phase2-legacy-reverse-key";
      const replay = await request(cookie, historicalPath, { reason: "Legacy correction" }, historicalKey);
      assert.equal(replay.status, 201);
      assert.equal(replay.id, "phase2-legacy-reversal");
      assert.equal((await request(cookie, historicalPath, { reason: "Different reason" }, historicalKey)).code, "IDEMPOTENCY_CONFLICT");
      assert.equal(await prisma.stockLedgerEntry.count({ where: { companyId, documentId: replay.id } }), 1);
      assert.equal((await request(cookie, "/stock-documents/" + tied.id + "/post", {}, postKey)).documentStatus, "REVERSED");
      assert.equal(await prisma.stockLedgerEntry.count({ where: { companyId, documentId: reversal.id } }), 1);
      const balance = await prisma.stockBalance.findFirstOrThrow({ where: { companyId } });
      assert.equal(balance.baseQuantity.toString(), "4");
      assert.equal(balance.inventoryValue.toString(), "8");
    });
});
