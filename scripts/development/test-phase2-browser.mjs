import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createServer } from "vite";

const target = new URL(process.env.DATABASE_URL ?? "");
assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) && /_test$/.test(target.pathname),
  "Browser fixtures require an explicit loopback PostgreSQL test database.");
const port = Number(process.env.STOCKERP_BROWSER_PORT ?? "55173");
const origin = `http://127.0.0.1:${port}`;
process.env.APP_ENV = "development";
process.env.NODE_ENV = "development";
process.env.FRONTEND_ORIGIN = origin;
process.env.EMAIL_DELIVERY_PROVIDER = "http";
const playwright = process.env.PLAYWRIGHT_MODULE
  ? pathToFileURL(resolve(process.env.PLAYWRIGHT_MODULE)).href : "playwright";
const { chromium } = await import(playwright);
const { prisma } = await import("../../backend/src/database/prisma.ts");
const { app } = await import("../../backend/src/app.ts");
const { tokenDigest } = await import("../../backend/src/modules/auth/password.ts");
const { seedCompanyRoles } = await import("../../backend/src/modules/companies/role-seed.ts");

let backend;
let vite;
let browser;
try {
  const [identity] = await prisma.$queryRaw`SELECT current_database() AS name`;
  assert.equal(identity.name, decodeURIComponent(target.pathname.slice(1)));
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH });
  const suffix = randomUUID();
  const company = await prisma.company.create({ data: { name: "Browser stock " + suffix } });
  const nextCompany = await prisma.company.create({ data: { name: "Browser other " + suffix } });
  const main = await prisma.$transaction(tx => seedCompanyRoles(tx, company.id));
  const other = await prisma.$transaction(tx => seedCompanyRoles(tx, nextCompany.id));
  const user = await prisma.user.create({ data: {
    email: suffix + "@example.invalid", displayName: "Browser fixture", passwordHash: "fixture",
    ownerApprovedAt: new Date(), emailVerifiedAt: new Date()
  } });
  await prisma.companyMembership.createMany({ data: [
    { companyId: company.id, userId: user.id, roleId: main.companyAdminRoleId, status: "ACTIVE" },
    { companyId: nextCompany.id, userId: user.id, roleId: other.companyAdminRoleId, status: "ACTIVE" }
  ] });
  const token = randomUUID();
  await prisma.authSession.create({ data: {
    userId: user.id, activeCompanyId: company.id, tokenHash: tokenDigest(token),
    expiresAt: new Date(Date.now() + 300_000)
  } });
  const year = await prisma.financialYear.create({ data: {
    companyId: company.id, code: "BROWSER", timezone: "UTC",
    startDate: new Date("2000-01-01"), endDate: new Date("2099-12-31")
  } });
  const unit = await prisma.unitOfMeasure.create({ data: { companyId: company.id, code: "EA", name: "Each", symbol: "ea" } });
  const item = await prisma.item.create({ data: { companyId: company.id, code: "BROWSER", name: "Browser item", baseUnitId: unit.id } });
  const warehouseId = randomUUID();
  await prisma.warehouseLocation.create({ data: {
    id: warehouseId, warehouseId, companyId: company.id, type: "WAREHOUSE", code: "MAIN", name: "Main"
  } });
  backend = await new Promise((resolveServer, reject) => {
    const server = app.listen(0, "127.0.0.1", () => resolveServer(server));
    server.once("error", reject);
  });
  const base = `http://127.0.0.1:${backend.address().port}/api/v1`;
  process.env.VITE_API_BASE_URL = base;
  const frontendRoot = resolve("frontend");
  process.chdir(frontendRoot);
  vite = await createServer({ root: frontendRoot, server: { host: "127.0.0.1", port, strictPort: true } });
  await vite.listen();
  async function stockRequest(path, body) {
    const response = await fetch(base + path, {
      method: "POST", body: JSON.stringify(body),
      headers: { Origin: origin, Cookie: "stockerp_session=" + token, "Content-Type": "application/json",
        "X-Stock-Company": company.id, "Idempotency-Key": randomUUID() }
    });
    assert.ok(response.ok, `Fixture stock operation returned HTTP ${response.status}`);
    return (await response.json()).data.document;
  }
  const opening = await stockRequest("/stock-documents", {
    type: "OPENING", financialYearId: year.id, effectiveDate: "2026-01-01",
    lines: [{ itemId: item.id, locationId: warehouseId, quantity: "10", unitCost: "2" }]
  });
  await stockRequest(`/stock-documents/${opening.id}/post`, {});

  const context = await browser.newContext();
  await context.addCookies([{ name: "stockerp_session", value: token, domain: "127.0.0.1", path: "/", httpOnly: true, sameSite: "Lax" }]);
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  page.on("dialog", dialog => dialog.accept(dialog.type() === "prompt" ? "Browser reversal" : undefined));
  async function dropCommittedResponse(action, pathname, status) {
    const routePattern = url => url.pathname === pathname;
    let complete;
    let fail;
    const committed = new Promise((resolveCommitted, reject) => { complete = resolveCommitted; fail = reject; });
    const handler = async route => {
      if (route.request().method() !== "POST") return route.continue();
      try {
        const response = await route.fetch();
        assert.equal(response.status(), status);
        await route.abort("connectionreset");
        complete();
      } catch (error) {
        await route.abort().catch(() => {});
        fail(error);
      }
    };
    await page.route(routePattern, handler);
    try {
      await action();
      await committed;
    } finally {
      await page.unroute(routePattern, handler);
    }
  }
  await page.goto(origin + "/inventory/purchase-receipt");
  await page.getByLabel("Financial year").selectOption(year.id);
  await page.getByLabel("Effective date").fill("2026-01-02");
  await page.getByLabel("Item", { exact: true }).selectOption(item.id);
  await page.getByLabel("Stock location").selectOption(warehouseId);
  await page.getByLabel("Quantity", { exact: true }).fill("2");
  await page.getByLabel("Unit cost (base unit)").fill("4");
  await dropCommittedResponse(() => page.getByRole("button", { name: "Create and post" }).click(), "/api/v1/stock-documents", 201);
  const receipt = await prisma.stockDocument.findFirstOrThrow({ where: { companyId: company.id, type: "RECEIPT" } });
  async function switchCompany(name) {
    await page.goto(origin + "/companies/select");
    await page.locator(".company-choice").filter({ hasText: name }).getByRole("button").click();
    await page.waitForURL(origin + "/");
    await page.goto(origin + "/inventory/purchase-receipt");
  }
  await switchCompany(nextCompany.name);
  await page.getByRole("button", { name: "Retry same submission" }).waitFor({ state: "hidden" });
  assert.equal(await prisma.stockDocument.count({ where: { companyId: nextCompany.id } }), 0);
  await switchCompany(company.name);
  await page.reload();
  await dropCommittedResponse(() => page.getByRole("button", { name: "Retry same submission" }).click(),
    `/api/v1/stock-documents/${receipt.id}/post`, 200);
  await page.reload();
  await page.getByRole("button", { name: "Retry same submission" }).click();
  await page.getByRole("button", { name: "Retry same submission" }).waitFor({ state: "hidden" });

  await page.goto(origin + "/inventory/stock-documents");
  const original = page.getByRole("row").filter({ hasText: receipt.documentNumber });
  await dropCommittedResponse(() => original.getByRole("button", { name: "Reverse", exact: true }).click(),
    `/api/v1/stock-documents/${receipt.id}/reverse`, 201);
  await page.reload();
  await original.getByText("REVERSED", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Retry same operation" }).click();
  await page.getByRole("button", { name: "Retry same operation" }).waitFor({ state: "hidden" });
  assert.equal(await prisma.stockDocument.count({ where: { companyId: company.id } }), 3);
  assert.equal(await prisma.stockLedgerEntry.count({ where: { companyId: company.id } }), 3);
  const balance = await prisma.stockBalance.findFirstOrThrow({ where: { companyId: company.id } });
  assert.deepEqual([balance.baseQuantity.toString(), balance.inventoryValue.toString()], ["10", "20"]);
  await page.goto(origin + "/inventory/stock-ledger");
  await page.getByRole("cell", { name: receipt.documentNumber, exact: true }).waitFor();
  await page.goto(origin + "/inventory/stock-balances");
  await page.getByRole("cell", { name: "20", exact: true }).waitFor();
  await page.goto(origin + "/reports");
  await page.getByText("₹20", { exact: true }).waitFor();

  const editDraft = await stockRequest("/stock-documents", {
    type: "RECEIPT", financialYearId: year.id, effectiveDate: "2026-01-02",
    lines: [{ itemId: item.id, locationId: warehouseId, quantity: "1", unitCost: "4" }]
  });
  await page.goto(origin + "/inventory/stock-documents");
  await page.getByRole("row").filter({ hasText: editDraft.documentNumber }).getByRole("link", { name: "Edit draft" }).click();
  await page.getByRole("button", { name: "Remove line" }).click();
  await page.getByLabel("Item", { exact: true }).selectOption(item.id);
  await page.getByLabel("Stock location").selectOption(warehouseId);
  await page.getByLabel("Quantity", { exact: true }).fill("3");
  await page.getByLabel("Unit cost (base unit)").fill("4");
  await page.getByRole("button", { name: "Save draft" }).click();
  await page.waitForURL(origin + "/inventory/stock-documents");
  const revised = await prisma.stockDocument.findUniqueOrThrow({ where: { id: editDraft.id }, include: { lines: true } });
  assert.equal(revised.status, "DRAFT");
  assert.equal(revised.lines[0].baseQuantity.toString(), "3");
  assert.equal(await prisma.stockLedgerEntry.count({ where: { documentId: editDraft.id } }), 0);
  await page.goto(origin + "/inventory/stock-valuation");
  await page.getByLabel("Company policy").waitFor();
  assert.equal(await page.getByLabel("Company policy").inputValue(), "WEIGHTED_AVERAGE");
  assert.equal(await page.getByLabel("Company policy").isDisabled(), true);

  await page.goto(origin + "/inventory/physical-stock-verification");
  await page.getByLabel("Financial year").selectOption(year.id);
  await page.getByLabel("Effective date").fill("2026-01-02");
  await page.getByLabel("Item", { exact: true }).selectOption(item.id);
  await page.getByLabel("Stock location").selectOption(warehouseId);
  await page.getByLabel("Counted quantity (base unit)").fill("9");
  await page.getByLabel("Reason", { exact: true }).fill("Browser cycle count");
  await page.getByRole("button", { name: "Create and post" }).click();
  await page.getByText("Posted", { exact: true }).waitFor();
  const count = await prisma.stockDocument.findFirstOrThrow({
    where: { companyId: company.id, movementKind: "PHYSICAL_COUNT" }, include: { lines: true }
  });
  assert.deepEqual(count.lines.map(line=>[line.systemQuantity.toString(), line.physicalQuantity.toString()]), [["10", "9"]]);

  await page.goto(origin + "/inventory/reorder-management");
  await page.getByRole("button", { name: "Details", exact: true }).first().click();
  await page.getByLabel("Reorder level", { exact: true }).fill("12");
  await page.getByLabel("Reorder quantity", { exact: true }).fill("6");
  await page.getByRole("button", { name: "Save policy" }).click();
  await page.getByRole("cell", { name: "LOW_STOCK", exact: true }).waitFor();
  assert.equal((await prisma.item.findUniqueOrThrow({ where: { id: item.id } })).reorderLevel.toString(), "12");
  const destination = randomUUID();
  await prisma.warehouseLocation.create({ data: {
    id: destination, warehouseId: destination, type: "WAREHOUSE", companyId: company.id, code: "DEST", name: "Destination"
  } });
  const transfer = await stockRequest("/stock-documents", {
    type: "TRANSFER", financialYearId: year.id, effectiveDate: "2026-01-02",
    lines: [{ itemId: item.id, locationId: warehouseId, destinationLocationId: destination, quantity: "2" }]
  });
  await page.goto(origin + "/inventory/stock-documents?type=TRANSFER");
  const shipment = page.getByRole("row").filter({ hasText: transfer.documentNumber });
  await shipment.getByRole("button", { name: "Dispatch", exact: true }).click();
  await shipment.getByText("IN TRANSIT", { exact: true }).waitFor();
  await shipment.getByRole("button", { name: "Receive", exact: true }).click();
  await page.getByLabel("Receipt financial year").selectOption(year.id);
  await page.getByLabel("Receipt date").fill("2026-01-03");
  await page.getByRole("button", { name: "Post full receipt" }).click();
  await shipment.getByText("RECEIVED", { exact: true }).waitFor();
  const received = await prisma.stockBalance.findFirstOrThrow({ where: { companyId: company.id, locationId: destination } });
  assert.deepEqual([received.baseQuantity.toString(), received.inventoryValue.toString()], ["2", "4"]);

  await page.goto(origin + "/reports");
  await page.getByLabel("Report", { exact: true }).selectOption("historical-balances");
  await page.getByLabel("To", { exact: true }).fill("2026-01-02");
  await page.getByRole("cell", { name: /Transit TR/ }).waitFor();
  await page.getByLabel("Report", { exact: true }).selectOption("weighted-ageing");
  await page.getByLabel("As of", { exact: true }).fill("2026-01-03");
  await page.getByRole("cell", { name: "Destination", exact: true }).waitFor();
  console.log("PASS: Chromium draft edit, stock reads, company switching, lost-response recovery, physical count, valuation policy, reorder, transit and dated reports");
} finally {
  await browser?.close();
  await vite?.close();
  if (backend) await new Promise(resolveClose => { backend.close(resolveClose); backend.closeAllConnections(); });
  await prisma.$disconnect();
}
