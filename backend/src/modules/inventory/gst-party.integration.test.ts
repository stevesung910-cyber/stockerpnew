import { after, before, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import express from "express";
import { prisma } from "../../database/prisma";
import { errorHandler } from "../../middleware/error-handler";
import { tokenDigest } from "../auth/password";
import { seedCompanyRoles } from "../companies/role-seed";
import { inventoryRouter } from "./inventory.routes";

let server: Server;
let baseUrl: string;

const fixtureCompanyIds: string[] = [];
const fixtureUserIds: string[] = [];

async function fixture() {
  const company = await prisma.company.create({ data: { name: "GST party fixture " + randomUUID() } });
  fixtureCompanyIds.push(company.id);
  const roles = await prisma.$transaction(tx => seedCompanyRoles(tx, company.id));
  const token = randomUUID();
  const user = await prisma.user.create({ data: {
    email: token + "@example.invalid", passwordHash: "fixture", displayName: "GST tester", ownerApprovedAt: new Date(),
  } });
  fixtureUserIds.push(user.id);
  await prisma.companyMembership.create({ data: { userId: user.id, companyId: company.id, roleId: roles.companyAdminRoleId, status: "ACTIVE" } });
  await prisma.authSession.create({ data: {
    tokenHash: tokenDigest(token), userId: user.id, activeCompanyId: company.id, expiresAt: new Date(Date.now() + 60_000),
  } });
  const cookie = "stockerp_session=" + token;
  const request = (path: string, method: "GET" | "POST" | "PATCH", body?: unknown) => fetch(baseUrl + path, {
    method,
    headers: { cookie, "X-Stock-Company": company.id, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { company, request };
}

before(async () => {
  assert.match(new URL(process.env.DATABASE_URL!).pathname, /_test$/);
  const app = express();
  app.use(express.json());
  app.use(inventoryRouter, errorHandler);
  await new Promise<void>((resolve, reject) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
    server.once("error", reject);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  baseUrl = "http://127.0.0.1:" + address.port;
});

after(async () => {
  try {
    if (server) {
      await new Promise<void>((resolve, reject) =>
        server.close(error => error ? reject(error) : resolve())
      );
    }

    if (fixtureCompanyIds.length || fixtureUserIds.length) {
      await prisma.$transaction(async tx => {
        // Parties created by these fixtures only.
        await tx.customer.deleteMany({
          where: { companyId: { in: fixtureCompanyIds } },
        });
        await tx.supplier.deleteMany({
          where: { companyId: { in: fixtureCompanyIds } },
        });

        // AuditEvent is append-only. Preserve audit evidence.
        if (fixtureUserIds.length) {
          await tx.authSession.deleteMany({
            where: { userId: { in: fixtureUserIds } },
          });
        }

        // Memberships must be removed before company roles.
        if (fixtureCompanyIds.length || fixtureUserIds.length) {
          await tx.companyMembership.deleteMany({
            where: {
              companyId: { in: fixtureCompanyIds },
              userId: { in: fixtureUserIds },
            },
          });
        }

        // CompanyRole deletion cascades its RolePermission rows.
        if (fixtureCompanyIds.length) {
          await tx.companyRole.deleteMany({
            where: { companyId: { in: fixtureCompanyIds } },
          });
          await tx.company.deleteMany({
            where: { id: { in: fixtureCompanyIds } },
          });
        }

        if (fixtureUserIds.length) {
          await tx.user.deleteMany({
            where: { id: { in: fixtureUserIds } },
          });
        }
      });
    }
  } finally {
    await prisma.$disconnect();
  }
});

const validGstin = "27AAPFU0939F1ZV";
const validPan = "AAPFU0939F";

it("creates customer and supplier records with normalized and validated GST details", async () => {
  const f = await fixture();
  for (const [path, code] of [["/customers", "GST-CUST"], ["/suppliers", "GST-SUP"]] as const) {
    const response = await f.request(path, "POST", {
      code, name: code, gstin: " 27aapfu0939f1zv ", pan: " aapfu0939f ",
      gstRegistrationType: "REGULAR", stateCode: "27", address: { city: "Pune" },
    });
    const json = await response.json();
    assert.equal(response.status, 201, JSON.stringify(json.error));
    const party = json.data.customer ?? json.data.supplier;
    assert.equal(party.gstin, validGstin);
    assert.equal(party.pan, validPan);
    assert.equal(party.stateCode, "27");
    assert.equal(party.gstRegistrationType, "REGULAR");
    assert.deepEqual(party.address, { city: "Pune" });
  }
});

it("rejects invalid GSTIN checksum, PAN mismatch, state mismatch and missing registered GSTIN", async () => {
  const f = await fixture();
  const cases = [
    { gstin: "27AAPFU0939F1Z0", pan: validPan, stateCode: "27", gstRegistrationType: "REGULAR" },
    { gstin: validGstin, pan: "ABCDE1234F", stateCode: "27", gstRegistrationType: "REGULAR" },
    { gstin: validGstin, pan: validPan, stateCode: "29", gstRegistrationType: "REGULAR" },
    { pan: validPan, stateCode: "27", gstRegistrationType: "REGULAR" },
  ];
  for (let index = 0; index < cases.length; index += 1) {
    const response = await f.request("/customers", "POST", { code: "BAD-" + index, name: "Invalid " + index, ...cases[index] });
    const json = await response.json();
    assert.equal(response.status, 400, JSON.stringify(json));
    assert.equal(json.error.code, "GST_VALIDATION_FAILED");
  }
});

it("allows an unregistered customer without GSTIN and validates merged values on partial updates", async () => {
  const f = await fixture();
  const created = await f.request("/customers", "POST", {
    code: "UNREG", name: "Unregistered customer", gstRegistrationType: "UNREGISTERED",
  });
  assert.equal(created.status, 201, JSON.stringify(await created.clone().json()));
  const createdJson = await created.json();
  const id = createdJson.data.customer.id as string;
  const upgraded = await f.request("/customers/" + id, "PATCH", {
    gstRegistrationType: "REGULAR", gstin: validGstin, pan: validPan, stateCode: "27",
  });
  assert.equal(upgraded.status, 200, JSON.stringify(await upgraded.clone().json()));
  const badPartial = await f.request("/customers/" + id, "PATCH", { stateCode: "29" });
  const badJson = await badPartial.json();
  assert.equal(badPartial.status, 400, JSON.stringify(badJson));
  assert.equal(badJson.error.code, "GST_VALIDATION_FAILED");
  const unrelated = await f.request("/customers/" + id, "PATCH", { phone: "9999999999" });
  assert.equal(unrelated.status, 200, JSON.stringify(await unrelated.json()));
});

it("does not allow a party from another company to be updated", async () => {
  const owner = await fixture();
  const other = await fixture();
  const created = await owner.request("/customers", "POST", { code: "TENANT", name: "Tenant party" });
  assert.equal(created.status, 201);
  const id = (await created.json()).data.customer.id as string;
  const response = await other.request("/customers/" + id, "PATCH", { name: "Cross-company edit" });
  assert.equal(response.status, 404, JSON.stringify(await response.json()));
  const persisted = await prisma.customer.findUniqueOrThrow({ where: { id } });
  assert.equal(persisted.name, "Tenant party");
});
