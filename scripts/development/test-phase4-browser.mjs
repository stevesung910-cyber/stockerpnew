import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createServer } from "vite";

const target = new URL(process.env.DATABASE_URL ?? "");
assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) && /_test$/.test(target.pathname),
  "Browser fixtures require an explicit loopback PostgreSQL test database.");
const port = Number(process.env.STOCKERP_BROWSER_PORT ?? "55177");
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
  const company = await prisma.company.create({ data: { name: "Trade browser " + suffix } });
  const roles = await prisma.$transaction(tx => seedCompanyRoles(tx, company.id));
  const user = await prisma.user.create({ data: {
    email: suffix + "@example.invalid", displayName: "Trade browser", passwordHash: "fixture",
    ownerApprovedAt: new Date(), emailVerifiedAt: new Date()
  } });
  await prisma.companyMembership.create({ data: {
    companyId: company.id, userId: user.id, roleId: roles.companyAdminRoleId, status: "ACTIVE"
  } });
  const token = randomUUID();
  await prisma.authSession.create({ data: {
    userId: user.id, activeCompanyId: company.id, tokenHash: tokenDigest(token), expiresAt: new Date(Date.now() + 300_000)
  } });
  const unit = await prisma.unitOfMeasure.create({ data: { companyId: company.id, code: "EA", name: "Each", symbol: "ea" } });
  const item = await prisma.item.create({ data: { companyId: company.id, code: "ITEM", name: "Trade item", baseUnitId: unit.id } });
  const customer = await prisma.customer.create({ data: { companyId: company.id, code: "BUY", name: "Buyer" } });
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
  const context = await browser.newContext();
  await context.addCookies([{ name: "stockerp_session", value: token, domain: "127.0.0.1", path: "/", httpOnly: true }]);
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on("dialog", dialog => dialog.accept());
  await page.goto(origin + "/trade/SALES_QUOTATION");
  await page.getByLabel("Customer", { exact: true }).selectOption(customer.id);
  await page.getByLabel("Item", { exact: true }).selectOption(item.id);
  await page.getByLabel("Quantity", { exact: true }).fill("3");
  await page.getByLabel("Base-unit price", { exact: true }).fill("0.335");
  await page.getByRole("button", { name: "Save draft", exact: true }).click();
  await page.getByRole("cell", { name: "INR 1.01", exact: true }).waitFor();
  await page.getByRole("button", { name: "Submit", exact: true }).click();
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await page.getByRole("cell", { name: "APPROVED", exact: true }).waitFor();
  const quote = await prisma.tradeDocument.findFirstOrThrow({ where: { companyId: company.id, kind: "SALES_QUOTATION" } });
  assert.equal(quote.status, "APPROVED");
  await page.getByRole("button", { name: "Details", exact: true }).click();
  await page.getByRole("button", { name: "Use as revision source", exact: true }).click();
  assert.equal(await page.getByLabel("Approved source document ID").inputValue(), quote.id);
  await page.goto(origin + "/trade/PURCHASE_INDENT");
  await page.getByLabel("Item", { exact: true }).selectOption(item.id);
  await page.getByLabel("Quantity", { exact: true }).fill("2");
  await page.getByRole("button", { name: "Save draft", exact: true }).click();
  await page.getByRole("cell", { name: "DRAFT", exact: true }).waitFor();
  assert.equal(await prisma.tradeDocument.count({ where: { companyId: company.id, kind: "PURCHASE_INDENT" } }), 1);
  assert.equal(await prisma.stockLedgerEntry.count({ where: { companyId: company.id } }), 0);
  const day = new Date().toISOString().slice(0, 10);
  const year = await prisma.financialYear.create({ data: { companyId: company.id, code: "TRADE", timezone: "UTC",
    startDate: new Date("2000-01-01"), endDate: new Date("2099-12-31") } });
  const locationId = randomUUID();
  await prisma.warehouseLocation.create({ data: { id: locationId, warehouseId: locationId, companyId: company.id,
    type: "WAREHOUSE", code: "MAIN", name: "Main" } });
  const supplier = await prisma.supplier.create({ data: { companyId: company.id, code: "SUP", name: "Supplier" } });
  const stock = async (path, payload) => {
    const response = await fetch(base + path, { method: "POST", headers: {
      Origin: origin, Cookie: "stockerp_session=" + token, "X-Stock-Company": company.id,
      "Idempotency-Key": randomUUID(), "Content-Type": "application/json"
    }, body: JSON.stringify(payload) });
    assert.ok(response.ok, `Stock fixture returned ${response.status}`);
    return (await response.json()).data.document;
  };
  const opening = await stock("/stock-documents", { type: "OPENING", financialYearId: year.id, effectiveDate: day,
    lines: [{ itemId: item.id, locationId, quantity: "1", unitCost: "2" }] });
  await stock("/stock-documents/" + opening.id + "/post", {});
  await page.goto(origin + "/trade/PURCHASE_ORDER");
  await page.getByLabel("Supplier", { exact: true }).selectOption(supplier.id);
  await page.getByLabel("Item", { exact: true }).selectOption(item.id);
  await page.getByLabel("Quantity", { exact: true }).fill("3");
  await page.getByLabel("Base-unit price", { exact: true }).fill("4");
  await page.getByRole("button", { name: "Save draft", exact: true }).click();
  await page.getByRole("button", { name: "Submit", exact: true }).click();
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await page.getByRole("cell", { name: "APPROVED", exact: true }).waitFor();
  const order = await prisma.tradeDocument.findFirstOrThrow({ where: { companyId: company.id, kind: "PURCHASE_ORDER" }, include: { lines: true } });
  await page.getByRole("button", { name: "Details", exact: true }).click();
  await page.getByLabel("Fulfillment financial year").selectOption(year.id);
  await page.getByLabel("Fulfillment warehouse").selectOption(locationId);
  await page.getByLabel("Order line", { exact: true }).selectOption(order.lines[0].id);
  await page.getByLabel("Fulfillment location").selectOption(locationId);
  await page.getByLabel("Fulfillment quantity", { exact: true }).fill("2");
  await page.getByRole("button", { name: "Post goods receipt", exact: true }).click();
  await page.getByText(/RECEIPT-.*POSTED/).waitFor();
  const balance = await prisma.stockBalance.findFirstOrThrow({ where: { companyId: company.id, itemId: item.id, locationId } });
  assert.deepEqual([balance.baseQuantity.toString(), balance.inventoryValue.toString()], ["3", "10"]);
  await page.goto(origin + "/trade/SALES_ORDER");
  await page.getByLabel("Customer", { exact: true }).selectOption(customer.id);
  await page.getByLabel("Item", { exact: true }).selectOption(item.id);
  await page.getByLabel("Quantity", { exact: true }).fill("1");
  await page.getByLabel("Base-unit price", { exact: true }).fill("4");
  await page.getByRole("button", { name: "Save draft", exact: true }).click();
  await page.getByRole("button", { name: "Submit", exact: true }).click();
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await page.getByRole("cell", { name: "APPROVED", exact: true }).waitFor();
  const salesOrder = await prisma.tradeDocument.findFirstOrThrow({
    where: { companyId: company.id, kind: "SALES_ORDER" }, include: { lines: true }
  });
  await page.getByRole("button", { name: "Details", exact: true }).click();
  await page.getByLabel("Fulfillment financial year").selectOption(year.id);
  await page.getByLabel("Fulfillment warehouse").selectOption(locationId);
  await page.getByLabel("Order line", { exact: true }).selectOption(salesOrder.lines[0].id);
  await page.getByLabel("Fulfillment location").selectOption(locationId);
  await page.getByLabel("Fulfillment quantity", { exact: true }).fill("1");
  await page.getByRole("button", { name: "Post delivery", exact: true }).click();
  for (const title of ["Delivery note", "Delivery challan"]) {
    const formPagePromise = context.waitForEvent("page");
    await page.getByRole("link", { name: title, exact: true }).click();
    const formPage = await formPagePromise;
    await formPage.getByRole("heading", { name: title, exact: true }).waitFor();
    assert.equal(await formPage.getByRole("cell", { name: "Trade item", exact: true }).count(), 1);
    await formPage.close();
  }
  console.log("PASS: Chromium quotation, approval, revision selection, purchase indent, partial GRN, sales delivery, note and challan");

} finally {
  await browser?.close();
  await vite?.close();
  if (backend) await new Promise(resolveClose => { backend.close(resolveClose); backend.closeAllConnections(); });
  await prisma.$disconnect();
}
