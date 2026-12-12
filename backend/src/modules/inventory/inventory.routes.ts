import { historicalReport } from "./historical-reports";
import { trackingQuantity, unreservedQuantity } from "./stock-availability";
import { reorderRecommendation, reorderThreshold, type ReorderPolicy } from "./reorder";
import { fifoAgeing, trackingReport } from "./tracking-reports";
import { ledgerFilters, parseInventoryFilters, locationFilter } from "./ledger-filters";
import { GST_REGISTRATION_TYPES, normalizeGstin, normalizePan, normalizeStateCode, stockMovementKinds, validatePartyGstDetails } from "@stockerp/shared";
import { Router, type RequestHandler } from "express";
import { stockCompanyTransaction } from "../../database/stock-company-transaction";
import { randomUUID } from "node:crypto";
import { Prisma } from "../../database/generated";
import { prisma } from "../../database/prisma";
import { requireAuth, requireCompany, requirePermission } from "../auth/auth.middleware";
import { assertActiveCompanyPermission } from "../companies/role-authorization";
import { auditContext, writeAuditEvent } from "../audit/audit.service";
import { z } from "zod";
import { rememberStockDocument, replayStockDocument, stockRequestHash } from "./stock-idempotency";
import { convertQuantity, fifoIssueValue, issueValue, movingAverageCost, receiptValue, roundQuantity, roundUnitCost } from "./valuation";

export const inventoryRouter = Router();
const checkStockCompany: RequestHandler = (req, res, next) => {
  const expectedCompany = req.header("X-Stock-Company");
  if (expectedCompany && expectedCompany !== req.auth!.companyId) {
    res.status(409).json({ error: { code: "COMPANY_CHANGED", message: "Switch back to the company that started this stock operation." },
      meta: { requestId: req.requestId } });
    return;
  }
  next();
};
const company = (req: Parameters<Parameters<typeof inventoryRouter.get>[1]>[0]) => req.auth!.companyId!;
const ctx = (req: Parameters<Parameters<typeof inventoryRouter.get>[1]>[0]) => ({ ...auditContext(req), actorUserId: req.auth!.userId, companyId: req.auth!.companyId! });
const fail = (message: string, status = 400, code = "INVALID_REQUEST") => Object.assign(new Error(message), { status, code });
const page = z.coerce.number().int().min(1).default(1);
const pageSize = z.coerce.number().int().min(1).max(100).default(25);
const listQuery = z.object({ page, pageSize, search: z.string().trim().max(100).optional() });
const storageCondition = z.enum(["AVAILABLE", "DAMAGED", "REJECTED"]);
const safeText = z.string().trim().min(1).max(200);
const date = z.coerce.date();
const decimal = (value: string | number) => new Prisma.Decimal(value);
const decimalText = z.string().trim().max(80).regex(/^-?\d{1,14}(?:\.\d{1,12})?$/, "Enter a decimal number.");
const money = (value: Prisma.Decimal) => value.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
const respond = (res: Parameters<Parameters<typeof inventoryRouter.get>[1]>[1], req: Parameters<Parameters<typeof inventoryRouter.get>[1]>[0], data: unknown, status = 200) => res.status(status).json({ data, meta: { requestId: req.requestId } });

function route(method: "get" | "post" | "patch", path: string, permission: string, handler: (req: any, res: any) => Promise<void>) {
  (inventoryRouter[method] as any)(path, requireAuth, requireCompany, checkStockCompany, requirePermission(permission), (req: any, res: any, next: (e?: unknown) => void) => Promise.resolve().then(() => {
    if (method !== "get" && path.startsWith("/stock-documents") && !req.header("X-Stock-Company")) {
      throw fail("X-Stock-Company is required for stock mutations.", 400, "COMPANY_REQUIRED");
    }
    return handler(req, res);
  }).catch(next));
}
async function auditedCreate<T>(req:any,action:string,targetType:string,create:(tx:Prisma.TransactionClient)=>Promise<T>):Promise<T>{return inventoryWrite(company(req), async tx=>{const result=await create(tx);await writeAuditEvent(tx,{...ctx(req),action,targetType,targetId:(result as any)?.id??null,outcome:"SUCCESS"});return result;});}
function listArgs(req: any) {
  const q = listQuery.parse(req.query); const skip = (q.page - 1) * q.pageSize;
  return { q, skip, take: q.pageSize };
}

// Financial years: DATE values are business dates; Company.timezone records the business timezone.
route("get", "/financial-years", "financial_years.view", async (req, res) => {
  const rows = await prisma.financialYear.findMany({ where: { companyId: company(req) }, orderBy: { startDate: "desc" } }); respond(res, req, { financialYears: rows });
});
route("get", "/financial-years/active", "financial_years.view", async (req,res)=>{const co=await prisma.company.findUniqueOrThrow({where:{id:company(req)},select:{timezone:true}});const today=new Date(`${businessDate(new Date(),co.timezone)}T00:00:00.000Z`);const financialYear=await prisma.financialYear.findFirst({where:{companyId:company(req),status:"OPEN",startDate:{lte:today},endDate:{gte:today}}});respond(res,req,{financialYear});});
route("get", "/financial-years/:id", "financial_years.view", async(req,res)=>{const financialYear=await prisma.financialYear.findFirst({where:{id:String(req.params.id),companyId:company(req)}});if(!financialYear)throw fail("Financial year not found.",404);respond(res,req,{financialYear});});
route("post", "/financial-years", "financial_years.manage", async (req, res) => {
  const input = z.object({ code: safeText.max(30), startDate: date, endDate: date, timezone: z.string().trim().min(1).max(80).refine(value=>{try{new Intl.DateTimeFormat("en",{timeZone:value});return true;}catch{return false;}}).optional() }).parse(req.body);
  if (input.startDate > input.endDate) throw fail("Financial year start must be on or before its end.");
  const row = await inventoryWrite(company(req), async tx => {
    const co = await tx.company.findUniqueOrThrow({ where: { id: company(req) }, select: { timezone: true } });
    const conflict = await tx.financialYear.findFirst({ where: { companyId: company(req), startDate: { lte: input.endDate }, endDate: { gte: input.startDate } } });
    if (conflict) throw fail("Financial-year dates overlap an existing year.", 409, "FINANCIAL_YEAR_OVERLAP");
    const created = await tx.financialYear.create({ data: { ...input, companyId: company(req), timezone: input.timezone ?? co.timezone } });
    await writeAuditEvent(tx, { ...ctx(req), action: "financial_year.created", targetType: "FinancialYear", targetId: created.id, outcome: "SUCCESS" }); return created;
  }); respond(res, req, { financialYear: row }, 201);
});
route("post", "/financial-years/:id/close", "finance.approve", async (req, res) => {
  const id = String(req.params.id); const row = await inventoryWrite(company(req), async tx => {
    const fy = await tx.financialYear.findFirst({ where: { id, companyId: company(req) } }); if (!fy) throw fail("Financial year not found.", 404, "NOT_FOUND");
    if (fy.status === "CLOSED") throw fail("Financial year is already closed.", 409, "PERIOD_CLOSED");
    const mismatch = await reconciliation(tx, company(req)); if (mismatch.length) throw fail("Cannot close a financial year while stock balances do not reconcile.", 409, "RECONCILIATION_REQUIRED");
    const closed = await tx.financialYear.update({ where: { id }, data: { status: "CLOSED", closedAt: new Date(), closedByUserId: req.auth!.userId } });
    await writeAuditEvent(tx, { ...ctx(req), action: "financial_year.closed", targetType: "FinancialYear", targetId: id, outcome: "SUCCESS" }); return closed;
  }); respond(res, req, { financialYear: row });
});
route("post", "/financial-years/:id/reopen", "finance.period_reopen", async (req, res) => {
  const { reason } = z.object({ reason: safeText.max(1000) }).parse(req.body); const id = String(req.params.id);
  const row = await inventoryWrite(company(req), async tx => { const fy = await tx.financialYear.findFirst({ where: { id, companyId: company(req) } }); if (!fy) throw fail("Financial year not found.", 404, "NOT_FOUND"); if (fy.status !== "CLOSED") throw fail("Only a closed financial year can be reopened.", 409);if(!fy.closedByUserId||fy.closedByUserId===req.auth!.userId)throw fail("A different authorized approver from the year closer must reopen this financial year.",403,"SECOND_APPROVER_REQUIRED"); const updated = await tx.financialYear.update({ where: { id }, data: { status: "OPEN", reopenedAt: new Date(), reopenedByUserId: req.auth!.userId } }); await writeAuditEvent(tx, { ...ctx(req), action: "financial_year.reopened", targetType: "FinancialYear", targetId: id, outcome: "SUCCESS", metadata: { reason } }); return updated; }); respond(res, req, { financialYear: row });
});

// Master data endpoints are always scoped by the server-derived active company.
route("get", "/item-categories", "categories.view", async (req, res) => { const { q, skip, take } = listArgs(req); const where = { companyId: company(req), ...(q.search ? { OR: [{ name: { contains: q.search, mode: "insensitive" as const } }, { code: { contains: q.search, mode: "insensitive" as const } }] } : {}) }; const [rows, total] = await Promise.all([prisma.itemCategory.findMany({ where, skip, take, orderBy: { name: "asc" } }), prisma.itemCategory.count({ where })]); respond(res, req, { rows, total, page: q.page, pageSize: take }); });
const categoryFields = z.object({
  code: safeText.max(40), name: safeText, description: z.string().max(500).optional(),
  parentId: z.string().optional().nullable()
});

async function validateCategoryParent(tx: Prisma.TransactionClient, companyId: string, parentId?: string | null, childId?: string) {
  const seen = new Set(childId ? [childId] : []);
  while (parentId) {
    if (seen.has(parentId)) throw fail("Category parent would create a cycle.", 409, "CATEGORY_CYCLE");
    seen.add(parentId);
    const parent = await tx.itemCategory.findFirst({
      where: { id: parentId, companyId, active: true }, select: { parentId: true }
    });
    if (!parent) throw fail("Parent category is not active in this company.", 404);
    parentId = parent.parentId;
  }
}

route("post", "/item-categories", "categories.create", async (req, res) => {
  const input = categoryFields.parse(req.body);
  const companyId = company(req);
  const category = await auditedCreate(req, "inventory.category_created", "ItemCategory", async tx => {
    await validateCategoryParent(tx, companyId, input.parentId);
    return tx.itemCategory.create({ data: { ...input, companyId } });
  });
  respond(res, req, { category }, 201);
});

route("get", "/item-categories/:id", "categories.view", async (req, res) => {
  const category = await prisma.itemCategory.findFirst({
    where: { id: String(req.params.id), companyId: company(req) }, include: { parent: true, children: true }
  });
  if (!category) throw fail("Category not found.", 404);
  respond(res, req, { category });
});

route("patch", "/item-categories/:id", "categories.edit", async (req, res) => {
  const id = String(req.params.id);
  const companyId = company(req);
  const input = categoryFields.partial().extend({ description: z.string().max(500).optional().nullable() }).parse(req.body);
  const category = await inventoryWrite(companyId, async tx => {
    if (!await tx.itemCategory.findFirst({ where: { id, companyId } })) throw fail("Category not found.", 404);
    await validateCategoryParent(tx, companyId, input.parentId, id);
    const updated = await tx.itemCategory.update({ where: { id }, data: input });
    await writeAuditEvent(tx, { ...ctx(req), action: "inventory.category_updated", targetType: "ItemCategory", targetId: id, outcome: "SUCCESS" });
    return updated;
  });
  respond(res, req, { category });
});

route("post", "/item-categories/:id/deactivate", "categories.edit", async (req, res) => {
  const id = String(req.params.id);
  const companyId = company(req);
  await inventoryWrite(companyId, async tx => {
    const updated = await tx.itemCategory.updateMany({ where: { id, companyId }, data: { active: false } });
    if (!updated.count) throw fail("Category not found.", 404);
    await writeAuditEvent(tx, { ...ctx(req), action: "inventory.category_deactivated", targetType: "ItemCategory", targetId: id, outcome: "SUCCESS" });
  });
  respond(res, req, { deactivated: true });
});

route("get", "/units", "units.view", async (req, res) => { const rows = await prisma.unitOfMeasure.findMany({ where: { companyId: company(req) }, orderBy: { code: "asc" } }); respond(res, req, { units: rows }); });
route("post", "/units", "units.create", async (req, res) => { const input = z.object({ code: safeText.max(30), name: safeText, symbol: safeText.max(20), decimalPlaces: z.number().int().min(0).max(6).default(6) }).parse(req.body); const row = await auditedCreate(req,"inventory.unit_created","UnitOfMeasure",tx=>tx.unitOfMeasure.create({ data: { ...input, companyId: company(req) } })); respond(res, req, { unit: row }, 201); });
route("patch", "/units/:id", "units.edit", async (req,res)=>{const id=String(req.params.id);const input=z.object({code:safeText.max(30).optional(),name:safeText.optional(),symbol:safeText.max(20).optional(),decimalPlaces:z.number().int().min(0).max(6).optional()}).parse(req.body);if(!await prisma.unitOfMeasure.findFirst({where:{id,companyId:company(req)}}))throw fail("Unit not found.",404);const row=await inventoryWrite(company(req), async tx=>{const updated=await tx.unitOfMeasure.update({where:{id},data:input});await writeAuditEvent(tx,{...ctx(req),action:"inventory.unit_updated",targetType:"UnitOfMeasure",targetId:id,outcome:"SUCCESS"});return updated;});respond(res,req,{unit:row});});
route("post", "/units/:id/deactivate", "units.edit", async (req,res)=>{const id=String(req.params.id);const result=await inventoryWrite(company(req), async tx=>{if(await tx.item.count({where:{companyId:company(req),baseUnitId:id}})||await tx.itemUnitConversion.count({where:{companyId:company(req),unitId:id}}))throw fail("Unit is referenced by an item or conversion and cannot be deactivated.",409);const row=await tx.unitOfMeasure.updateMany({where:{id,companyId:company(req)},data:{active:false}});if(!row.count)throw fail("Unit not found.",404);await writeAuditEvent(tx,{...ctx(req),action:"inventory.unit_deactivated",targetType:"UnitOfMeasure",targetId:id,outcome:"SUCCESS"});return row;});respond(res,req,{deactivated:result.count===1});});
route("get", "/items", "items.view", async (req, res) => { const { q, skip, take } = listArgs(req); const where = { companyId: company(req), ...(q.search ? { OR: [{ name: { contains: q.search, mode: "insensitive" as const } }, { code: { contains: q.search, mode: "insensitive" as const } }] } : {}) }; const [rows,total] = await Promise.all([prisma.item.findMany({ where, skip, take, include: { category: true, baseUnit: true }, orderBy: { name: "asc" } }), prisma.item.count({ where })]); respond(res,req,{rows,total,page:q.page,pageSize:take}); });
route("get", "/items/:id", "items.view", async(req,res)=>{const item=await prisma.item.findFirst({where:{id:String(req.params.id),companyId:company(req)},include:{category:true,baseUnit:true,hsnCode:true,taxConfiguration:true,conversions:{include:{unit:true}}}});if(!item)throw fail("Item not found.",404);respond(res,req,{item});});
type ItemReferences = { categoryId?: string | null; hsnCodeId?: string | null; taxConfigurationId?: string | null };

async function validateItemReferences(tx: Prisma.TransactionClient, companyId: string, references: ItemReferences) {
  const scope = { companyId, active: true };
  if (references.categoryId && !await tx.itemCategory.findFirst({ where: { ...scope, id: references.categoryId } }))
    throw fail("Category is not active in this company.");
  if (references.hsnCodeId && !await tx.hsnCode.findFirst({ where: { ...scope, id: references.hsnCodeId } }))
    throw fail("HSN code is not active in this company.");
  if (references.taxConfigurationId && !await tx.gstTaxConfiguration.findFirst({ where: { ...scope, id: references.taxConfigurationId } }))
    throw fail("Tax configuration is not active in this company.");
}

route("post", "/items", "items.manage", async (req,res) => { const input=z.object({code:safeText.max(50),name:safeText,description:z.string().max(1000).optional(),categoryId:z.string().optional().nullable(),baseUnitId:z.string(),hsnCodeId:z.string().optional().nullable(),taxConfigurationId:z.string().optional().nullable(),batchTracked:z.boolean().optional(),serialTracked:z.boolean().optional(),reorderLevel:decimalText.default("0")}).parse(req.body); const reorder=bounded(roundQuantity(decimal(input.reorderLevel)),6); if(reorder.isNegative()) throw fail("Reorder level cannot be negative.");const row=await inventoryWrite(company(req), async tx=>{if(!await tx.unitOfMeasure.findFirst({where:{id:input.baseUnitId,companyId:company(req),active:true}}))throw fail("Select an active base unit from this company.");await validateItemReferences(tx,company(req),input); const item=await tx.item.create({data:{...input,companyId:company(req),reorderLevel:reorder}});await writeAuditEvent(tx,{...ctx(req),action:"inventory.item_created",targetType:"Item",targetId:item.id,outcome:"SUCCESS"});return item;}); respond(res,req,{item:row},201); });
route("patch", "/items/:id", "items.manage", async (req,res)=>{const id=String(req.params.id);const input=z.object({code:safeText.max(50).optional(),name:safeText.optional(),description:z.string().max(1000).optional().nullable(),categoryId:z.string().optional().nullable(),baseUnitId:z.string().optional(),hsnCodeId:z.string().optional().nullable(),taxConfigurationId:z.string().optional().nullable(),batchTracked:z.boolean().optional(),serialTracked:z.boolean().optional(),reorderLevel:decimalText.optional(),active:z.boolean().optional()}).parse(req.body);const row=await inventoryWrite(company(req), async tx=>{const current=await tx.item.findFirst({where:{id,companyId:company(req)}});if(!current)throw fail("Item not found.",404);if(input.baseUnitId&&input.baseUnitId!==current.baseUnitId&&(await tx.stockDocumentLine.count({where:{companyId:company(req),itemId:id}})||await tx.itemUnitConversion.count({where:{companyId:company(req),itemId:id}})))throw fail("Base unit cannot change while stock documents or conversions reference the item.",409,"BASE_UNIT_IMMUTABLE");if(input.active===true&&!input.baseUnitId&&!await tx.unitOfMeasure.findFirst({where:{id:current.baseUnitId,companyId:company(req),active:true}}))throw fail("Select an active base unit from this company.");if(input.baseUnitId&&!await tx.unitOfMeasure.findFirst({where:{id:input.baseUnitId,companyId:company(req),active:true}}))throw fail("Select an active base unit from this company.");await validateItemReferences(tx,company(req),input);
if (((input.batchTracked ?? current.batchTracked) !== current.batchTracked ||
    (input.serialTracked ?? current.serialTracked) !== current.serialTracked) &&
    await tx.stockLedgerEntry.findFirst({ where: { companyId: company(req), itemId: id }, select: { id: true } })) {
  throw fail("Tracking settings are locked by posted stock history.", 409, "TRACKING_LOCKED");
}
const {reorderLevel,...fields}=input;
const reorder=reorderLevel===undefined?undefined:bounded(roundQuantity(decimal(reorderLevel)),6);
if(reorder?.isNegative())throw fail("Reorder level cannot be negative.");
if (reorder && current.maximumStock?.lt(reorder)) throw fail("Reorder level exceeds maximum stock.");
const updated=await tx.item.update({where:{id},data:{...fields,reorderLevel:reorder}});await writeAuditEvent(tx,{...ctx(req),action:"inventory.item_updated",targetType:"Item",targetId:id,outcome:"SUCCESS"});return updated;});respond(res,req,{item:row});});
route("post", "/items/:id/deactivate", "items.manage", async (req,res)=>{const id=String(req.params.id);const row=await inventoryWrite(company(req), async tx=>{const found=await tx.item.findFirst({where:{id,companyId:company(req)}});if(!found)throw fail("Item not found.",404);const updated=await tx.item.update({where:{id},data:{active:false}});await writeAuditEvent(tx,{...ctx(req),action:"inventory.item_deactivated",targetType:"Item",targetId:id,outcome:"SUCCESS"});return updated;});respond(res,req,{item:row});});
route("get", "/items/:id/conversions", "items.view", async (req,res)=>{const itemId=String(req.params.id);if(!await prisma.item.findFirst({where:{id:itemId,companyId:company(req)}}))throw fail("Item not found.",404);const conversions=await prisma.itemUnitConversion.findMany({where:{companyId:company(req),itemId},include:{unit:true},orderBy:{effectiveFrom:"desc"}});respond(res,req,{conversions});});
route("post", "/items/:id/conversions", "items.manage", async (req,res)=>{const itemId=String(req.params.id);const input=z.object({unitId:z.string(),factorToBase:decimalText,effectiveFrom:date,effectiveTo:date.optional().nullable()}).parse(req.body);const factor=bounded(roundQuantity(decimal(input.factorToBase)),6);if(!factor.gt(0))throw fail("Conversion factor must be positive.");if(input.effectiveTo&&input.effectiveTo<input.effectiveFrom)throw fail("Conversion end date precedes its start.");const row=await inventoryWrite(company(req), async tx=>{const item=await tx.item.findFirst({where:{id:itemId,companyId:company(req)}});if(!item)throw fail("Item not found.",404);if(input.unitId===item.baseUnitId)throw fail("Base unit does not need an alternate conversion.");if(!await tx.unitOfMeasure.findFirst({where:{id:input.unitId,companyId:company(req),active:true}}))throw fail("Alternate unit is not active in this company.",404);const overlap=await tx.itemUnitConversion.findFirst({where:{companyId:company(req),itemId,unitId:input.unitId,effectiveFrom:{lte:input.effectiveTo??new Date("9999-12-31")},OR:[{effectiveTo:null},{effectiveTo:{gte:input.effectiveFrom}}]}});if(overlap)throw fail("Conversion effective dates overlap.",409);const conversion=await tx.itemUnitConversion.create({data:{...input,companyId:company(req),itemId,factorToBase:factor}});await writeAuditEvent(tx,{...ctx(req),action:"inventory.conversion_created",targetType:"ItemUnitConversion",targetId:conversion.id,outcome:"SUCCESS"});return conversion;});respond(res,req,{conversion:row},201);});
route("get", "/hsn-codes", "taxes.view", async (req,res)=>{const rows=await prisma.hsnCode.findMany({where:{companyId:company(req),active:true},orderBy:{code:"asc"}});respond(res,req,{hsnCodes:rows});});
route("post", "/hsn-codes", "taxes.manage", async (req,res)=>{const input=z.object({code:safeText.max(20),description:safeText,effectiveFrom:date,effectiveTo:date.optional().nullable()}).parse(req.body); if(input.effectiveTo&&input.effectiveTo<input.effectiveFrom)throw fail("Effective end precedes start."); const overlap=await prisma.hsnCode.findFirst({where:{companyId:company(req),code:input.code,effectiveFrom:{lte:input.effectiveTo??new Date("9999-12-31")},OR:[{effectiveTo:null},{effectiveTo:{gte:input.effectiveFrom}}]}});if(overlap)throw fail("HSN effective dates overlap.",409);const row=await auditedCreate(req,"inventory.hsn_created","HsnCode",tx=>tx.hsnCode.create({data:{...input,companyId:company(req)}}));respond(res,req,{hsnCode:row},201);});
route("get", "/gst-configurations", "taxes.view", async (req,res)=>{const rows=await prisma.gstTaxConfiguration.findMany({where:{companyId:company(req),active:true},orderBy:{code:"asc"}});respond(res,req,{configurations:rows});});
route("post", "/gst-configurations", "taxes.manage", async (req,res)=>{const input=z.object({code:safeText.max(40),description:safeText,taxType:safeText.max(40),jurisdiction:safeText.max(120),cgstRate:decimalText.default("0"),sgstRate:decimalText.default("0"),igstRate:decimalText.default("0"),cessRate:decimalText.default("0"),effectiveFrom:date,effectiveTo:date.optional().nullable()}).parse(req.body); const rates=[input.cgstRate,input.sgstRate,input.igstRate,input.cessRate].map(value=>decimal(value).toDecimalPlaces(4,Prisma.Decimal.ROUND_HALF_UP)); if(rates.some(v=>v.isNegative()||v.greaterThan(100)))throw fail("Tax rates must be between zero and one hundred."); if(input.effectiveTo&&input.effectiveTo<input.effectiveFrom)throw fail("Effective end precedes start."); const overlap=await prisma.gstTaxConfiguration.findFirst({where:{companyId:company(req),code:input.code,effectiveFrom:{lte:input.effectiveTo??new Date("9999-12-31")},OR:[{effectiveTo:null},{effectiveTo:{gte:input.effectiveFrom}}]}});if(overlap)throw fail("Tax configuration effective dates overlap.",409); const row=await auditedCreate(req,"inventory.tax_configuration_created","GstTaxConfiguration",tx=>tx.gstTaxConfiguration.create({data:{...input,companyId:company(req),cgstRate:rates[0],sgstRate:rates[1],igstRate:rates[2],cessRate:rates[3]}}));respond(res,req,{configuration:row},201);});

route("patch", "/hsn-codes/:id", "taxes.manage", async(req,res)=>{const id=String(req.params.id);const input=z.object({description:safeText.optional(),effectiveFrom:date.optional(),effectiveTo:date.optional().nullable(),active:z.boolean().optional()}).parse(req.body);const row=await inventoryWrite(company(req), async tx=>{const current=await tx.hsnCode.findFirst({where:{id,companyId:company(req)}});if(!current)throw fail("HSN code not found.",404);const start=input.effectiveFrom??current.effectiveFrom,end=input.effectiveTo===undefined?current.effectiveTo:input.effectiveTo;if(end&&end<start)throw fail("Effective end precedes start.");const conflict=await tx.hsnCode.findFirst({where:{companyId:company(req),code:current.code,id:{not:id},effectiveFrom:{lte:end??new Date("9999-12-31")},OR:[{effectiveTo:null},{effectiveTo:{gte:start}}]}});if(conflict)throw fail("HSN effective dates overlap.",409);const updated=await tx.hsnCode.update({where:{id},data:input});await writeAuditEvent(tx,{...ctx(req),action:"inventory.hsn_updated",targetType:"HsnCode",targetId:id,outcome:"SUCCESS"});return updated;});respond(res,req,{hsnCode:row});});
route("patch", "/gst-configurations/:id", "taxes.manage", async(req,res)=>{const id=String(req.params.id);const schema=z.object({description:safeText.optional(),cgstRate:decimalText.optional(),sgstRate:decimalText.optional(),igstRate:decimalText.optional(),cessRate:decimalText.optional(),effectiveFrom:date.optional(),effectiveTo:date.optional().nullable(),active:z.boolean().optional()});const input=schema.parse(req.body);const row=await inventoryWrite(company(req), async tx=>{const current=await tx.gstTaxConfiguration.findFirst({where:{id,companyId:company(req)}});if(!current)throw fail("GST configuration not found.",404);const rates={...(input.cgstRate===undefined?{}:{cgstRate:decimal(input.cgstRate).toDecimalPlaces(4,Prisma.Decimal.ROUND_HALF_UP)}),...(input.sgstRate===undefined?{}:{sgstRate:decimal(input.sgstRate).toDecimalPlaces(4,Prisma.Decimal.ROUND_HALF_UP)}),...(input.igstRate===undefined?{}:{igstRate:decimal(input.igstRate).toDecimalPlaces(4,Prisma.Decimal.ROUND_HALF_UP)}),...(input.cessRate===undefined?{}:{cessRate:decimal(input.cessRate).toDecimalPlaces(4,Prisma.Decimal.ROUND_HALF_UP)})};if(Object.values(rates).some(v=>v.isNegative()||v.greaterThan(100)))throw fail("Tax rates must be between zero and one hundred.");const start=input.effectiveFrom??current.effectiveFrom,end=input.effectiveTo===undefined?current.effectiveTo:input.effectiveTo;if(end&&end<start)throw fail("Effective end precedes start.");const conflict=await tx.gstTaxConfiguration.findFirst({where:{companyId:company(req),code:current.code,jurisdiction:current.jurisdiction,taxType:current.taxType,id:{not:id},effectiveFrom:{lte:end??new Date("9999-12-31")},OR:[{effectiveTo:null},{effectiveTo:{gte:start}}]}});if(conflict)throw fail("GST configuration effective dates overlap.",409);const {cgstRate:_a,sgstRate:_b,igstRate:_c,cessRate:_d,...fields}=input;const updated=await tx.gstTaxConfiguration.update({where:{id},data:{...fields,...rates}});await writeAuditEvent(tx,{...ctx(req),action:"inventory.tax_configuration_updated",targetType:"GstTaxConfiguration",targetId:id,outcome:"SUCCESS"});return updated;});respond(res,req,{configuration:row});});

for (const kind of ["suppliers", "customers"] as const) {
  const delegate: any = kind === "suppliers" ? prisma.supplier : prisma.customer;
  const partyLabel = kind === "suppliers" ? "Supplier" : "Customer";
  const partyKey = kind.slice(0, -1);
  const gstFields = z.object({
    gstin: z.string().trim().max(15).optional().nullable(),
    pan: z.string().trim().max(10).optional().nullable(),
    gstRegistrationType: z.enum(GST_REGISTRATION_TYPES).optional().nullable(),
    stateCode: z.string().trim().max(2).optional().nullable(),
  });
  const normalizeGstFields = (input: z.infer<typeof gstFields>) => ({
    gstin: input.gstin == null || !normalizeGstin(input.gstin) ? null : normalizeGstin(input.gstin),
    pan: input.pan == null || !normalizePan(input.pan) ? null : normalizePan(input.pan),
    gstRegistrationType: input.gstRegistrationType ?? null,
    stateCode: input.stateCode == null || !input.stateCode.trim() ? null : normalizeStateCode(input.stateCode),
  });
  const validateGstFields = (values: { gstin?: string | null; pan?: string | null; gstRegistrationType?: string | null; stateCode?: string | null }) => {
    const result = validatePartyGstDetails({
      gstin: values.gstin,
      pan: values.pan,
      registrationType: values.gstRegistrationType,
      stateCode: values.stateCode,
    });
    if (!result.valid) throw fail(result.errors.join(" "), 400, "GST_VALIDATION_FAILED");
  };

  route("get", `/${kind}`, `${kind}.view`, async (req,res)=>{const {q,skip,take}=listArgs(req); const where={companyId:company(req),...(q.search?{OR:[{name:{contains:q.search,mode:"insensitive" as const}},{code:{contains:q.search,mode:"insensitive" as const}}]}:{})}; const [rows,total]=await Promise.all([delegate.findMany({where,skip,take,orderBy:{name:"asc"}}),delegate.count({where})]);respond(res,req,{rows,total,page:q.page,pageSize:take});});

  route("post", `/${kind}`, `${kind}.create`, async (req,res)=>{
    const schema = z.object({
      code:safeText.max(50), name:safeText, email:z.string().email().optional().nullable(),
      phone:z.string().max(30).optional().nullable(), gstin:z.string().trim().max(15).optional().nullable(),
      pan:z.string().trim().max(10).optional().nullable(), gstRegistrationType:z.enum(GST_REGISTRATION_TYPES).optional().nullable(),
      state:z.string().max(100).optional().nullable(), stateCode:z.string().trim().max(2).optional().nullable(),
      address:z.record(z.string(),z.unknown()).optional()
    });
    const input = schema.parse(req.body);
    const gst = normalizeGstFields(input);
    validateGstFields(gst);
    const row=await auditedCreate(req,`inventory.${partyKey}_created`,partyLabel,tx=>kind==="suppliers"
      ? tx.supplier.create({data:{...input,...gst,address:input.address as Prisma.InputJsonValue|undefined,companyId:company(req)}})
      : tx.customer.create({data:{...input,...gst,address:input.address as Prisma.InputJsonValue|undefined,companyId:company(req)}}));
    respond(res,req,{[partyKey]:row},201);
  });

  route("patch", `/${kind}/:id`, `${kind}.edit`, async(req,res)=>{
    const id=String(req.params.id);
    const schema = z.object({
      code:safeText.max(50).optional(), name:safeText.optional(), email:z.string().email().optional().nullable(),
      phone:z.string().max(30).optional().nullable(), gstin:z.string().trim().max(15).optional().nullable(),
      pan:z.string().trim().max(10).optional().nullable(), gstRegistrationType:z.enum(GST_REGISTRATION_TYPES).optional().nullable(),
      state:z.string().max(100).optional().nullable(), stateCode:z.string().trim().max(2).optional().nullable(),
      address:z.record(z.string(),z.unknown()).optional(), active:z.boolean().optional()
    });
    const input=schema.parse(req.body);
    const current=await delegate.findFirst({where:{id,companyId:company(req)}});
    if(!current)throw fail("Party not found.",404);
    const hasGstChanges = ["gstin", "pan", "gstRegistrationType", "stateCode"].some(key => Object.prototype.hasOwnProperty.call(input, key));
    const gst = normalizeGstFields({
      gstin: input.gstin === undefined ? current.gstin : input.gstin,
      pan: input.pan === undefined ? current.pan : input.pan,
      gstRegistrationType: input.gstRegistrationType === undefined ? current.gstRegistrationType : input.gstRegistrationType,
      stateCode: input.stateCode === undefined ? current.stateCode : input.stateCode,
    });
    if (hasGstChanges) validateGstFields(gst);
    const {gstin:_gstin,pan:_pan,gstRegistrationType:_registration,stateCode:_stateCode,...otherFields}=input;
    const data = {...otherFields,...(hasGstChanges?gst:{}),...(input.address?{address:input.address as Prisma.InputJsonValue}:{})};
    const row=await prisma.$transaction(async tx=>{
      const model=kind==="suppliers"?tx.supplier:tx.customer;
      const updated=await (model as any).update({where:{id_companyId:{id,companyId:company(req)}},data});
      await writeAuditEvent(tx,{...ctx(req),action:`inventory.${partyKey}_updated`,targetType:partyLabel,targetId:id,outcome:"SUCCESS"});
      return updated;
    });
    respond(res,req,{[partyKey]:row});
  });
}

route("get", "/warehouses", "warehouses.view", async (req,res)=>{const rows=await prisma.warehouseLocation.findMany({where:{companyId:company(req),type:"WAREHOUSE",stockCondition:{not:"TRANSIT"}},orderBy:{code:"asc"}});respond(res,req,{warehouses:rows});});
route("post", "/warehouses", "warehouses.create", async (req,res)=>{const input=z.object({code:safeText.max(40),name:safeText,stockCondition:storageCondition.optional()}).parse(req.body);const id=randomUUID();const row=await auditedCreate(req,"inventory.warehouse_created","WarehouseLocation",tx=>tx.warehouseLocation.create({data:{...input,id,companyId:company(req),warehouseId:id,type:"WAREHOUSE"}}));respond(res,req,{warehouse:row},201);});
route("patch", "/warehouses/:id", "warehouses.edit", async(req,res)=>{const id=String(req.params.id);const input=z.object({code:safeText.max(40).optional(),name:safeText.optional(),active:z.boolean().optional(),stockCondition:storageCondition.optional()}).parse(req.body);const row=await inventoryWrite(company(req), async tx=>{const root=await tx.warehouseLocation.findFirst({where:{id,companyId:company(req),type:"WAREHOUSE",stockCondition:{not:"TRANSIT"}}});if(!root)throw fail("Warehouse not found.",404);await validateConditionChange(tx, root, input.stockCondition);if(input.active===false)await assertLocationCanDeactivate(tx,company(req),id);const updated=await tx.warehouseLocation.update({where:{id},data:input});await writeAuditEvent(tx,{...ctx(req),action:"inventory.warehouse_updated",targetType:"WarehouseLocation",targetId:id,outcome:"SUCCESS"});return updated;});respond(res,req,{warehouse:row});});
route("patch", "/locations/:id", "warehouses.edit", async (req, res) => {
  const companyId = company(req);
  const id = String(req.params.id);
  const input = z.object({ code: safeText.max(40).optional(), name: safeText.optional(), active: z.boolean().optional(), stockCondition: storageCondition.optional() }).parse(req.body);
  const location = await inventoryWrite(companyId, async tx => {
    const current = await tx.warehouseLocation.findFirst({ where: { id, companyId, type: { not: "WAREHOUSE" } } });
    if (!current) throw fail("Internal location not found.", 404, "NOT_FOUND");
    await validateConditionChange(tx, current, input.stockCondition);
    if (input.active === false) await assertLocationCanDeactivate(tx, companyId, id);
    if (input.active === true && current.parentId) await activeLocation(tx, companyId, current.parentId);
    const updated = await tx.warehouseLocation.update({ where: { id }, data: input });
    await writeAuditEvent(tx, { ...ctx(req), action: "inventory.location_updated", targetType: "WarehouseLocation", targetId: id, outcome: "SUCCESS" });
    return updated;
  });
  respond(res, req, { location });
});
route("post", "/locations/:id/deactivate", "warehouses.edit", async(req,res)=>{const id=String(req.params.id);const row=await inventoryWrite(company(req), async tx=>{const location=await tx.warehouseLocation.findFirst({where:{id,companyId:company(req)}});if(!location)throw fail("Location not found.",404);await assertLocationCanDeactivate(tx,company(req),id);const updated=await tx.warehouseLocation.update({where:{id},data:{active:false}});await writeAuditEvent(tx,{...ctx(req),action:"inventory.location_deactivated",targetType:"WarehouseLocation",targetId:id,outcome:"SUCCESS"});return updated;});respond(res,req,{location:row});});
route("get", "/warehouses/:id/locations", "warehouses.view", async (req,res)=>{const id=String(req.params.id);const rows=await prisma.warehouseLocation.findMany({where:{companyId:company(req),warehouseId:id},orderBy:[{type:"asc"},{code:"asc"}]});respond(res,req,{locations:rows});});
route("post", "/warehouses/:id/locations", "warehouses.create", async (req,res)=>{const warehouseId=String(req.params.id);const input=z.object({parentId:z.string(),type:z.enum(["RACK","SHELF","BIN"]),code:safeText.max(40),name:safeText,stockCondition:storageCondition.optional()}).parse(req.body);if(input.type!=="BIN"&&input.stockCondition&&input.stockCondition!=="AVAILABLE")throw fail("Select a storage bin for retained stock.");const expected={RACK:"WAREHOUSE",SHELF:"RACK",BIN:"SHELF"}[input.type];const row=await inventoryWrite(company(req), async tx=>{const parent=await tx.warehouseLocation.findFirst({where:{id:input.parentId,companyId:company(req),warehouseId,type:expected as any,active:true}});if(!parent)throw fail("Parent is invalid for this location type.");const root=await activeLocation(tx,company(req),warehouseId);
if(root.stockCondition==="TRANSIT")throw fail("Transit locations are managed by transfer actions.",409,"TRANSIT_ACTION_REQUIRED");
await activeLocation(tx,company(req),parent.id);const location=await tx.warehouseLocation.create({data:{...input,companyId:company(req),warehouseId}});await writeAuditEvent(tx,{...ctx(req),action:"inventory.location_created",targetType:"WarehouseLocation",targetId:location.id,outcome:"SUCCESS"});return location;});respond(res,req,{location:row},201);});

const stockLineSchema=z.object({itemId:z.string(),locationId:z.string(),destinationLocationId:z.string().optional(),quantity:decimalText.optional(),physicalQuantity:decimalText.optional(),unitId:z.string().optional(),unitCost:decimalText.optional(),batchNumber:safeText.optional(),serialNumber:safeText.optional(),manufacturedOn:date.optional(),expiresOn:date.optional()});
const createDocSchema = z.object({
  type: z.enum(["OPENING", "RECEIPT", "ISSUE", "TRANSFER", "ADJUSTMENT"]),
  financialYearId: z.string(),
  effectiveDate: date,
  reason: z.string().max(1000).optional(),
  movementKind: safeText.optional(),
  referenceType: safeText.optional(),
  referenceId: safeText.optional(),
  referenceNumber: safeText.optional(),
  remarks: z.string().trim().max(1000).optional(),
  lines: z.array(stockLineSchema).min(1).max(500)
});
const transitReceiptInput = z.object({ financialYearId: safeText, effectiveDate: date, remarks: z.string().trim().max(1000).optional() }).strict();
type DraftInput = z.infer<typeof createDocSchema>;
const stockTypePermissions: Record<DraftInput["type"], string> = {
  OPENING: "inventory.opening.manage", RECEIPT: "inventory.receive", ISSUE: "inventory.issue",
  TRANSFER: "inventory.transfer", ADJUSTMENT: "inventory.adjust"
};

function parseDraft(body: unknown) {
  const input = createDocSchema.parse(body);
  if (input.type === "ADJUSTMENT" && !input.reason?.trim()) throw fail("Stock adjustments require a reason.");
  if (input.movementKind && !(stockMovementKinds[input.type] as readonly string[]).includes(input.movementKind)) {
    throw fail("Movement kind is invalid for this document type.");
  }
  if (Boolean(input.referenceType) !== Boolean(input.referenceId)) throw fail("Reference type and ID must be supplied together.");
  const isCount = input.movementKind === "PHYSICAL_COUNT";
  const countedLocations = new Set<string>();
  for (const line of input.lines) {
    if (isCount) {
      if (line.physicalQuantity === undefined || line.quantity !== undefined) throw fail("Supply only the counted quantity for physical counts.");
      const key = JSON.stringify([line.itemId, line.locationId, line.batchNumber, line.serialNumber]);
      if (countedLocations.has(key)) throw fail("Count each item, location and tracking identity once per document.");
      countedLocations.add(key);
    } else if (line.quantity === undefined || line.physicalQuantity !== undefined) {
      throw fail("Movement quantity is required.");
    }
  }
  return input;
}

function movementMetadata(input: DraftInput) {
  return {
    movementKind: input.movementKind ?? null,
    referenceType: input.referenceType ?? null,
    referenceId: input.referenceId ?? null,
    referenceNumber: input.referenceNumber ?? null,
    remarks: input.remarks ?? null
  };
}

async function locationQuantity(tx: Prisma.TransactionClient, companyId: string, itemId: string, locationId: string) {
  const balance = await tx.stockBalance.findUnique({
    where: { companyId_itemId_locationId: { companyId, itemId, locationId } },
    select: { baseQuantity: true }
  });
  return balance?.baseQuantity ?? decimal(0);
}

async function validateDraftPeriod(tx: Prisma.TransactionClient, companyId: string, input: DraftInput) {
  const year = await tx.financialYear.findFirst({
    where: { id: input.financialYearId, companyId, status: "OPEN", startDate: { lte: input.effectiveDate }, endDate: { gte: input.effectiveDate } }
  });
  if (!year) throw fail("An open financial year containing the effective date is required.", 409, "FINANCIAL_YEAR_INVALID");
}

async function draftLines(tx: Prisma.TransactionClient, companyId: string, documentId: string, input: DraftInput) {
  const rows: Prisma.StockDocumentLineCreateManyInput[] = [];
  for (const [index, line] of input.lines.entries()) {
    const item = await tx.item.findFirst({ where: { id: line.itemId, companyId, active: true } });
    if (!item) throw fail("Item not found or inactive.", 404);
    const { batchNumber, serialNumber, manufacturedOn, expiresOn } = line;
    if (item.batchTracked !== Boolean(batchNumber) || item.serialTracked !== Boolean(serialNumber))
      throw fail("Batch and serial numbers must match the item's tracking settings.");
    if ((manufacturedOn || expiresOn) && !batchNumber) throw fail("Batch dates require a batch number.");
    if (manufacturedOn && expiresOn && manufacturedOn > expiresOn) throw fail("Expiry date precedes manufacture date.");
    const unitId = line.unitId ?? item.baseUnitId;
    let factor = new Prisma.Decimal(1);
    if (unitId !== item.baseUnitId) {
      const conversion = await tx.itemUnitConversion.findFirst({
        where: { companyId, itemId: item.id, unitId, active: true, effectiveFrom: { lte: input.effectiveDate },
          OR: [{ effectiveTo: null }, { effectiveTo: { gte: input.effectiveDate } }] }
      });
      if (!conversion) throw fail("No effective conversion exists for this item and unit.");
      factor = conversion.factorToBase;
    }
    let systemQuantity: Prisma.Decimal | undefined;
    let physicalQuantity: Prisma.Decimal | undefined;
    if (line.physicalQuantity !== undefined) {
      if (unitId !== item.baseUnitId) throw fail("Physical counts must use the base unit.");
      const count = decimal(line.physicalQuantity);
      if (count.isNegative()) throw fail("Counted quantity cannot be negative.");
      physicalQuantity = bounded(roundQuantity(count), 6);
      if (serialNumber && !physicalQuantity.equals(0) && !physicalQuantity.equals(1))
        throw fail("Each serial can only be counted as present or absent.");
      systemQuantity = await trackingQuantity(tx, { companyId, itemId: item.id, locationId: line.locationId, batchNumber, serialNumber });
    }
    const entered = bounded(physicalQuantity === undefined
      ? roundQuantity(decimal(line.quantity!))
      : physicalQuantity.minus(systemQuantity!), 6);
    if (input.movementKind === "POSITIVE_ADJUSTMENT" && entered.lt(0)) throw fail("Positive adjustments require a positive quantity.");
    if (["NEGATIVE_ADJUSTMENT", "DAMAGED", "REJECTED", "EXPIRED", "WRITE_OFF"].includes(input.movementKind ?? "") && entered.gt(0))
      throw fail("This adjustment requires a negative quantity.");
    if (entered.isZero() && physicalQuantity === undefined) throw fail("Quantity must be nonzero.");
    if (input.type !== "ADJUSTMENT" && entered.isNegative()) throw fail("Quantity must be positive for this document type.");
    const source = await activeLocation(tx, companyId, line.locationId);
    if (source.stockCondition === "TRANSIT" || !["BIN", "WAREHOUSE"].includes(source.type)) throw fail("Stock must be assigned to an active warehouse or bin.");
    let destinationId: string | null = null;
    if (input.type === "TRANSFER") {
      if (!line.destinationLocationId || line.destinationLocationId === source.id) throw fail("Transfer destination is invalid.");
      const destination = await activeLocation(tx, companyId, line.destinationLocationId);
      if (destination.stockCondition === "TRANSIT" || !["BIN", "WAREHOUSE"].includes(destination.type)) throw fail("Transfer destination is invalid.");
      destinationId = destination.id;
    }
    const base = bounded(convertQuantity(entered, factor), 6);
    if (base.isZero() && physicalQuantity === undefined) throw fail("Converted quantity rounds to zero.");
    if (serialNumber && !base.abs().equals(1) && !(base.isZero() && physicalQuantity !== undefined)) throw fail("Each serialized line must move one base unit.");
    const cost = bounded(roundUnitCost(decimal(line.unitCost ?? "0")), 8);
    if (cost.isNegative()) throw fail("Base-unit cost cannot be negative.");
    rows.push({ companyId, documentId, lineNumber: index + 1, itemId: item.id, locationId: source.id,
      destinationLocationId: destinationId, enteredQuantity: entered, enteredUnitId: unitId, conversionFactor: factor,
      baseQuantity: base, systemQuantity, physicalQuantity, batchNumber, serialNumber, manufacturedOn, expiresOn, unitCost: cost, lineValue: bounded(receiptValue(base.abs(), cost), 2), hsnSnapshot: null });
  }
  return rows;
}

route("post", "/stock-documents", "inventory.create", async (req, res) => {
  const input = parseDraft(req.body);
  const companyId = company(req);
  const key = idempotencyKey.parse(req.header("Idempotency-Key"));
  const hash = stockRequestHash(input);
  const document = await authorizedStockWrite(req, ["inventory.create", stockTypePermissions[input.type]], async tx => {
    const replay = await replayStockDocument(tx, companyId, "create", key, hash);
    if (replay) return replay;
    await validateDraftPeriod(tx, companyId, input);
    let openingBatch = null;
    if (input.type === "OPENING") {
      openingBatch = await tx.openingStockBatch.findUnique({ where: { companyId } });
      if (openingBatch && openingBatch.status !== "DRAFT") throw fail("Initial opening stock has already been finalized.", 409, "OPENING_EXISTS");
      openingBatch ??= await tx.openingStockBatch.create({ data: { companyId } });
      if (await tx.stockDocument.count({ where: { companyId, openingBatchId: openingBatch.id } }))
        throw fail("Opening stock must be a single document containing all opening lines.", 409, "OPENING_BATCH_DOCUMENT_EXISTS");
    }
    const row = await tx.stockDocument.create({ data: { companyId, financialYearId: input.financialYearId,
      openingBatchId: openingBatch?.id, type: input.type, status: "DRAFT", documentNumber: `${input.type}-${randomUUID()}`,
      effectiveDate: input.effectiveDate, ...movementMetadata(input), reason: input.reason, createdByUserId: req.auth!.userId } });
    await tx.stockDocumentLine.createMany({ data: await draftLines(tx, companyId, row.id, input) });
    const result = await rememberStockDocument(tx, companyId, "create", key, hash, row.id);
    await writeAuditEvent(tx, { ...ctx(req), action: "inventory.document_created", targetType: "StockDocument", targetId: row.id,
      outcome: "SUCCESS", metadata: { type: input.type } });
    return result;
  });
  respond(res, req, { document }, 201);
});

route("patch", "/stock-documents/:id", "inventory.edit", async (req, res) => {
  const id = String(req.params.id);
  const input = parseDraft(req.body);
  const companyId = company(req);
  const key = idempotencyKey.parse(req.header("Idempotency-Key"));
  const hash = stockRequestHash({ id, input });
  const document = await authorizedStockWrite(req, ["inventory.edit", stockTypePermissions[input.type]], async tx => {
    const replay = await replayStockDocument(tx, companyId, "edit", key, hash);
    if (replay) return replay;
    const draft = await tx.stockDocument.findFirst({ where: { id, companyId, status: "DRAFT" }, select: { type: true } });
    if (!draft) throw fail("Draft stock document not found.", 404, "NOT_FOUND");
    if (draft.type !== input.type) throw fail("A stock draft's type cannot change.");
    await validateDraftPeriod(tx, companyId, input);
    const lines = await draftLines(tx, companyId, id, input);
    await tx.stockDocument.update({ where: { id }, data: {
      financialYearId: input.financialYearId, effectiveDate: input.effectiveDate, ...movementMetadata(input), reason: input.reason ?? null
    } });
    await tx.stockDocumentLine.deleteMany({ where: { companyId, documentId: id } });
    await tx.stockDocumentLine.createMany({ data: lines });
    const result = await rememberStockDocument(tx, companyId, "edit", key, hash, id);
    await writeAuditEvent(tx, { ...ctx(req), action: "inventory.document_edited", targetType: "StockDocument", targetId: id, outcome: "SUCCESS" });
    return result;
  });
  respond(res, req, { document });
});

route("get", "/stock-documents", "inventory.view", async (req, res) => {
  const { q, skip, take } = listArgs(req);
  const filters = z.object({
    type: z.enum(["OPENING", "RECEIPT", "ISSUE", "TRANSFER", "ADJUSTMENT", "REVERSAL"]).optional(),
    status: z.enum(["DRAFT", "POSTED", "REVERSED"]).optional(),
    sort: z.enum(["asc", "desc"]).default("desc"), movementKind: safeText.optional()
  }).parse(req.query);
  const where: Prisma.StockDocumentWhereInput = {
    companyId: company(req), type: filters.type, status: filters.status, movementKind: filters.movementKind,
    OR: q.search ? [
      { documentNumber: { contains: q.search, mode: "insensitive" } },
      { referenceNumber: { contains: q.search, mode: "insensitive" } }
    ] : undefined
  };
  const [documents, total] = await prisma.$transaction([
    prisma.stockDocument.findMany({
      where, skip, take, orderBy: [{ createdAt: filters.sort }, { id: filters.sort }], include: { lines: true, transitDispatch: { include: { receipt: { select: { status: true } } } }, transitReceipt: true }
    }), prisma.stockDocument.count({ where })
  ], { isolationLevel: "RepeatableRead" });
  respond(res, req, { documents, total, page: q.page, pageSize: take });
});
route("get", "/stock-documents/:id", "inventory.view", async (req,res)=>{const row=await prisma.stockDocument.findFirst({where:{id:String(req.params.id),companyId:company(req)},include:{lines:true,reversalOf:true,reversals:true,transitDispatch:{include:{receipt:true}},transitReceipt:true}});if(!row)throw fail("Stock document not found.",404,"NOT_FOUND");respond(res,req,{document:row});});
route("post", "/stock-documents/:id/post", "inventory.approve", async (req,res)=>{
  const id=String(req.params.id);
  const key=idempotencyKey.parse(req.header("Idempotency-Key"));
  const requestHash=stockRequestHash({id,body:req.body??{}});
  const result=await authorizedStockWrite(req,["inventory.approve"], async tx=>{
    const replay=await replayStockDocument(tx,company(req),"post",key,requestHash);
    if(replay)return replay;
    await postStockDocument(tx, company(req), id, req.auth!.userId, ctx(req));
    return rememberStockDocument(tx, company(req), "post", key, requestHash, id);
  });
  respond(res, req, { document: result });
});

// A source producer owns the company lock and authorization. It commits the linked source row with these movements.
export async function postSourceStockDocument(
  tx: Prisma.TransactionClient, audit: ReturnType<typeof ctx>, input: unknown, receiptValues?: readonly Prisma.Decimal[]
) {
  const draft = parseDraft(input);
  if (draft.type !== "RECEIPT" && draft.type !== "ISSUE") throw fail("Source stock must be inward or outward.");
  const companyId = audit.companyId;
  await validateDraftPeriod(tx, companyId, draft);
  const row = await tx.stockDocument.create({ data: {
    companyId, financialYearId: draft.financialYearId, type: draft.type,
    documentNumber: `${draft.type}-${randomUUID()}`, effectiveDate: draft.effectiveDate,
    ...movementMetadata(draft), reason: draft.reason, createdByUserId: audit.actorUserId
  } });
  const lines = await draftLines(tx, companyId, row.id, draft);
  if (receiptValues) {
    if (draft.type !== "RECEIPT" || draft.movementKind !== "CUSTOMER_RETURN" || receiptValues.length !== lines.length)
      throw fail("Source receipt valuation requires one value per customer return line.");
    lines.forEach((line, index) => { line.lineValue = bounded(receiptValues[index], 2); });
  }
  await tx.stockDocumentLine.createMany({ data: lines });
  await writeAuditEvent(tx, { ...audit, action: "inventory.document_created", targetType: "StockDocument",
    targetId: row.id, outcome: "SUCCESS", metadata: { type: draft.type } });
  await postStockDocument(tx, companyId, row.id, audit.actorUserId, audit, false, Boolean(receiptValues));
  return row.id;
}

async function postStockDocument(tx: Prisma.TransactionClient, tenant: string, id: string, actor: string, audit: ReturnType<typeof ctx>, transit = false, sourceReceiptValuation = false) {
    const doc=await tx.stockDocument.findFirst({where:{id,companyId:tenant,status:"DRAFT"},include:{lines:{orderBy:{lineNumber:"asc"}},transitDispatch:true,transitReceipt:true}});
    if(!doc)throw fail("Draft stock document not found.",404,"NOT_FOUND");
    if ((doc.transitDispatch || doc.transitReceipt) && !transit)
      throw fail("Use the dispatch or receipt action for this transfer.", 409, "TRANSIT_ACTION_REQUIRED");
    const fy=await tx.financialYear.findFirst({where:{id:doc.financialYearId,companyId:tenant,status:"OPEN",startDate:{lte:doc.effectiveDate},endDate:{gte:doc.effectiveDate}}});
    if(!fy)throw fail("Document financial year is closed or invalid.",409,"PERIOD_CLOSED");
    if(doc.type!=="OPENING"){
      const opening=await tx.openingStockBatch.findUnique({where:{companyId:tenant}});
      if(!opening||opening.status!=="POSTED")throw fail("Complete the initial opening-stock batch before normal posting.",409,"OPENING_REQUIRED");
    }
    const latest=await latestMovementDate(tx,tenant,doc.lines.map(line=>line.itemId));
    if(latest&&latest>doc.effectiveDate)throw fail("Effective date precedes posted stock history for an item.",409,"BACKDATED_STOCK");
    for(const line of doc.lines){
      if (line.systemQuantity !== null) {
        const current = await trackingQuantity(tx, line);
        if (!current.equals(line.systemQuantity)) throw fail("Stock changed since this count was saved. Verify the count and save the draft again.", 409, "STALE_PHYSICAL_COUNT");
      }
      const item=await tx.item.findFirst({where:{id:line.itemId,companyId:tenant,active:true}});
      if(!item)throw fail("Item is unavailable.",409);
      const unit=await tx.unitOfMeasure.findFirst({where:{id:line.enteredUnitId,companyId:tenant,active:true}});
      if(!unit)throw fail("Unit is unavailable.",409);
      let factor=new Prisma.Decimal(1);
      if(line.enteredUnitId!==item.baseUnitId){
        const conversion=await tx.itemUnitConversion.findFirst({where:{companyId:tenant,itemId:line.itemId,
          unitId:line.enteredUnitId,active:true,effectiveFrom:{lte:doc.effectiveDate},
          OR:[{effectiveTo:null},{effectiveTo:{gte:doc.effectiveDate}}]}});
        if(!conversion)throw fail("Unit conversion is unavailable. Recreate this draft.",409,"CONVERSION_CHANGED");
        factor=conversion.factorToBase;
      }
      const quantity=convertQuantity(line.enteredQuantity,factor);
      if(!factor.equals(line.conversionFactor)||(quantity.isZero() && line.physicalQuantity === null)||!quantity.equals(line.baseQuantity))
        throw fail("Unit conversion changed or is inconsistent. Recreate this draft.",409,"CONVERSION_CHANGED");
    }
    const { stockValuationMethod: valuationMethod } = await tx.company.findUniqueOrThrow({
      where: { id: doc.companyId }, select: { stockValuationMethod: true }
    });
    await tx.stockDocument.update({
      where: { id: doc.id }, data: { status: "POSTED", postedAt: new Date(), postedByUserId: actor }
    });
    for (const line of doc.lines) {
      const { companyId, itemId, locationId, destinationLocationId } = line;
      const storage = await validateLocationMode(tx, companyId, locationId);
      if (doc.type === "ISSUE" && storage.stockCondition !== "AVAILABLE" && doc.movementKind !== "PURCHASE_RETURN")
        throw fail("This location holds retained stock. Use a transfer, adjustment or purchase return.", 409, "STOCK_CONDITION");
      if (line.baseQuantity.isZero()) continue;
      if (destinationLocationId) await validateLocationMode(tx, companyId, destinationLocationId);
      const quantity = line.baseQuantity.abs();
      const source = { companyId, itemId, locationId };
      const baseMovement = {
        companyId, itemId, documentId: doc.id, lineId: line.id, effectiveDate: doc.effectiveDate, entryType: doc.type, valuationMethod
      };
      const consumesStock = doc.type === "ISSUE" || doc.type === "TRANSFER" || line.baseQuantity.isNegative();
      if (!consumesStock) {
        await recordMovement(tx, {
          ...baseMovement, locationId, signedBaseQuantity: quantity, unitCost: line.unitCost,
          signedInventoryValue: sourceReceiptValuation ? line.lineValue : receiptValue(quantity, line.unitCost)
        }, "INSUFFICIENT_STOCK");
        continue;
      }

      if ((await locationQuantity(tx, companyId, itemId, locationId)).lt(quantity)) {
        throw fail("Insufficient stock at this location.", 409, "INSUFFICIENT_STOCK");
      }
      await validateTrackedMovement(tx, companyId, line.id, locationId, quantity.neg());
      let value: Prisma.Decimal;
      let cost: Prisma.Decimal;
      if (valuationMethod === "FIFO") {
        value = await fifoIssueValue(tx, source, quantity, line);
        cost = roundUnitCost(movingAverageCost(quantity, value)!);
      } else if (doc.transitReceipt) {
        const dispatchValue = await tx.stockLedgerEntry.findFirstOrThrow({
          where: { companyId, documentId: doc.transitReceipt.dispatchId, locationId, line: { lineNumber: line.lineNumber } }
        });
        cost = dispatchValue.unitCost;
        value = dispatchValue.signedInventoryValue;
      } else {
        const { _sum } = await tx.stockBalance.aggregate({ where: { companyId, itemId }, _sum: { baseQuantity: true, inventoryValue: true } });
        const companyQuantity = _sum.baseQuantity ?? decimal(0);
        const companyValue = _sum.inventoryValue ?? decimal(0);
        cost = roundUnitCost(movingAverageCost(companyQuantity, companyValue)!);
        value = companyQuantity.equals(quantity) ? money(companyValue) : issueValue(quantity, cost);
      }

      await recordMovement(tx, {
        ...baseMovement, locationId, signedBaseQuantity: quantity.neg(), signedInventoryValue: value.neg(), unitCost: bounded(cost, 8)
      }, "INSUFFICIENT_STOCK");
      if (doc.type === "TRANSFER") {
        if (!destinationLocationId) throw fail("Transfer destination is missing.");
        await recordMovement(tx, {
          ...baseMovement, locationId: destinationLocationId, signedBaseQuantity: quantity, signedInventoryValue: value, unitCost: cost
        }, "INSUFFICIENT_STOCK");
      }
    }
    if(doc.type==="OPENING"){const changed=await tx.openingStockBatch.updateMany({where:{id:doc.openingBatchId!,companyId:tenant,status:"DRAFT"},data:{status:"POSTED",finalizedAt:new Date(),finalizedByUserId:actor}});if(changed.count!==1)throw fail("Opening batch was already finalized.",409,"OPENING_EXISTS");}
    await writeAuditEvent(tx, { ...audit, action: "inventory.document_posted", targetType: "StockDocument",
      targetId: doc.id, outcome: "SUCCESS", metadata: { type: doc.type, lines: doc.lines.length } });

}

route("post", "/stock-documents/:id/dispatch", "inventory.approve", async (req, res) => {
  const companyId = company(req);
  const id = String(req.params.id);
  const key = idempotencyKey.parse(req.header("Idempotency-Key"));
  const hash = stockRequestHash({ id, input: z.object({}).strict().parse(req.body ?? {}) });
  const document = await authorizedStockWrite(req, ["inventory.approve", "inventory.transfer"], async tx => {
    const existing = await replayStockDocument(tx, companyId, "dispatch", key, hash);
    if (existing) return existing;
    const draft = await tx.stockDocument.findFirst({
      where: { id, companyId, type: "TRANSFER", status: "DRAFT" }, include: { lines: true }
    });
    if (!draft) throw fail("Draft transfer not found.", 409, "DISPATCH_UNAVAILABLE");
    const identities = new Set(draft.lines.map(line => JSON.stringify([line.itemId, line.batchNumber, line.serialNumber])));
    if (identities.size !== draft.lines.length)
      throw fail("Dispatch one line per item, batch and serial identity. Split duplicate identities into separate transfers.");
    const locationId = randomUUID();
    await tx.warehouseLocation.create({ data: {
      id: locationId, warehouseId: locationId, companyId, type: "WAREHOUSE",
      stockCondition: "TRANSIT", code: "TRANSIT-" + id, name: "Transit " + draft.documentNumber
    } });
    await tx.stockTransit.create({ data: { companyId, dispatchId: id, locationId } });
    for (const line of draft.lines) {
      if (!line.destinationLocationId) throw fail("Transfer destination is missing.");
      const destination = await activeLocation(tx, companyId, line.destinationLocationId);
      if (destination.stockCondition === "TRANSIT") throw fail("Select a physical destination.");
      await tx.stockDocumentLine.update({ where: { id: line.id }, data: {
        receiptDestinationId: line.destinationLocationId, destinationLocationId: locationId
      } });
    }
    await postStockDocument(tx, companyId, id, req.auth!.userId, ctx(req), true);
    await writeAuditEvent(tx, { ...ctx(req), action: "inventory.transfer_dispatched", targetType: "StockDocument",
      targetId: id, outcome: "SUCCESS", metadata: { locationId } });
    return rememberStockDocument(tx, companyId, "dispatch", key, hash, id);
  });
  respond(res, req, { document });
});

route("post", "/stock-documents/:id/receive", "inventory.approve", async (req, res) => {
  const companyId = company(req);
  const id = String(req.params.id);
  const key = idempotencyKey.parse(req.header("Idempotency-Key"));
  const input = transitReceiptInput.parse(req.body);
  const hash = stockRequestHash({ id, input });
  const document = await authorizedStockWrite(req, ["inventory.approve", "inventory.transfer"], async tx => {
    const existing = await replayStockDocument(tx, companyId, "receive", key, hash);
    if (existing) return existing;
    const shipment = await tx.stockTransit.findFirst({
      where: { companyId, dispatchId: id, receiptId: null, dispatch: { status: "POSTED" } },
      include: { dispatch: { include: { lines: { include: { item: { select: { baseUnitId: true } } } } } } }
    });
    if (!shipment) throw fail("Transfer is unavailable for receipt.", 409, "RECEIPT_UNAVAILABLE");
    const receipt = await tx.stockDocument.create({ data: {
      ...input, companyId, type: "TRANSFER", documentNumber: "TR-RECEIPT-" + randomUUID(),
      referenceType: "STOCK_DISPATCH", referenceId: id, referenceNumber: shipment.dispatch.documentNumber,
      createdByUserId: req.auth!.userId,
      lines: { create: shipment.dispatch.lines.map(line => ({
        lineNumber: line.lineNumber, itemId: line.itemId, locationId: shipment.locationId, destinationLocationId: line.receiptDestinationId,
        enteredUnitId: line.item.baseUnitId, enteredQuantity: line.baseQuantity, conversionFactor: decimal(1), baseQuantity: line.baseQuantity,
        unitCost: line.unitCost, lineValue: line.lineValue, batchNumber: line.batchNumber, serialNumber: line.serialNumber
      })) }
    } });
    await tx.stockTransit.update({ where: { dispatchId_companyId: { dispatchId: id, companyId } }, data: { receiptId: receipt.id } });
    await postStockDocument(tx, companyId, receipt.id, req.auth!.userId, ctx(req), true);
    await writeAuditEvent(tx, { ...ctx(req), action: "inventory.transfer_received", targetType: "StockDocument",
      targetId: receipt.id, outcome: "SUCCESS", metadata: { dispatchId: id } });
    return rememberStockDocument(tx, companyId, "receive", key, hash, receipt.id);
  });
  respond(res, req, { document }, 201);
});

route("post", "/stock-documents/:id/reverse", "inventory.cancel", async (req,res)=>{
  const id=String(req.params.id);
  const {reason}=z.object({reason:safeText.max(1000)}).parse(req.body);
  const key=idempotencyKey.parse(req.header("Idempotency-Key"));
  const requestHash=stockRequestHash({id,reason});
  const companyId=company(req);
  const reversal=await authorizedStockWrite(req,["inventory.cancel"], async tx=>{
    const commercialReturn = await tx.tradeReturn.findFirst({
      where: { companyId, stockDocumentId: id }, include: { fulfillment: { include: { order: true } } }
    });
    if (commercialReturn) {
      const permission = commercialReturn.fulfillment.order.kind === "SALES_ORDER" ? "sales.cancel" : "purchase.cancel";
      await assertActiveCompanyPermission(tx, req.auth!.userId, companyId, permission);
    }
    const replay=await replayStockDocument(tx,companyId,"reverse",key,requestHash);
    if(replay)return replay;
    const original=await tx.stockDocument.findFirst({
      where:{id,companyId,status:"POSTED"},
      include:{lines:{orderBy:{lineNumber:"asc"}},financialYear:true}
    });
    if(!original)throw fail("Posted document not found.",404);
    if(original.type==="OPENING"||original.type==="REVERSAL")
      throw fail("Opening stock requires an adjustment. Reversal documents cannot be reversed.",409,"REVERSAL_UNSUPPORTED");
    const movementLines = original.lines.filter(line => !line.baseQuantity.isZero());
    if (!movementLines.length) throw fail("This count recorded no stock movement.", 409, "REVERSAL_UNSUPPORTED");
    const itemIds=movementLines.map(line=>line.itemId);
    const dependent=await tx.stockDocument.findFirst({
      where:{companyId,status:"POSTED",type:{not:"REVERSAL"},postingOrder:{gt:original.postingOrder!},ledgerEntries:{some:{itemId:{in:itemIds}}}},
      select:{id:true}
    });
    if(dependent)throw fail("Reverse later active documents for these items first.",409,"REVERSAL_DEPENDENCY");
    const latest=await latestMovementDate(tx,companyId,itemIds);
    let effectiveDate=latest&&latest>original.effectiveDate?latest:original.effectiveDate;
    if(original.financialYear.status==="CLOSED"){
      const co=await tx.company.findUniqueOrThrow({where:{id:companyId},select:{timezone:true}});
      const today=new Date(businessDate(new Date(),co.timezone)+"T00:00:00.000Z");
      if(today>effectiveDate)effectiveDate=today;
    }
    const fy=await tx.financialYear.findFirst({where:{companyId,status:"OPEN",startDate:{lte:effectiveDate},endDate:{gte:effectiveDate}}});
    if(!fy)throw fail("Reversal requires an open financial year for its effective date.",409,"PERIOD_CLOSED");
    const created=await tx.stockDocument.create({
      data:{companyId,financialYearId:fy.id,type:"REVERSAL",status:"DRAFT",documentNumber:"REV-"+randomUUID(),
        effectiveDate,reason,reversalOfId:id,createdByUserId:req.auth!.userId,
        lines:{create:movementLines.map(line=>({
          lineNumber:line.lineNumber,itemId:line.itemId,locationId:line.locationId,
          destinationLocationId:line.destinationLocationId,enteredQuantity:line.enteredQuantity.neg(),
          enteredUnitId:line.enteredUnitId,conversionFactor:line.conversionFactor,baseQuantity:line.baseQuantity.neg(),
          unitCost:line.unitCost,lineValue:line.lineValue,batchNumber:line.batchNumber,serialNumber:line.serialNumber,
          manufacturedOn:line.manufacturedOn,expiresOn:line.expiresOn
        }))}
      },include:{lines:true}
    });
    await tx.stockDocument.update({where:{id:created.id},data:{status:"POSTED",postedByUserId:req.auth!.userId,postedAt:new Date()}});
    const entries=await tx.stockLedgerEntry.findMany({
      where:{companyId,documentId:id},include:{line:true},orderBy:[{line:{lineNumber:"desc"}},{signedBaseQuantity:"desc"},{id:"asc"}]
    });
    if(entries.length!==movementLines.length*(original.type==="TRANSFER"?2:1))
      throw fail("The original document has incomplete ledger history.",409,"REVERSAL_UNSAFE");
    for(const entry of entries){
      await activeLocation(tx,companyId,entry.locationId);
      const qty=entry.signedBaseQuantity.neg(),value=entry.signedInventoryValue.neg();
      const balanceKey={companyId,itemId:entry.itemId,locationId:entry.locationId};
      const reverseLine=created.lines.find(line=>line.lineNumber===entry.line.lineNumber)!;
      await recordMovement(tx,{...balanceKey,documentId:created.id,lineId:reverseLine.id,effectiveDate,
        signedBaseQuantity:qty,signedInventoryValue:value,unitCost:entry.unitCost,valuationMethod:entry.valuationMethod,entryType:"REVERSAL",reversalOfId:entry.id},"REVERSAL_UNSAFE");
    }
    for(const locationId of new Set(entries.map(entry=>entry.locationId))){
      const remaining=await tx.stockBalance.findFirst({where:{companyId,locationId,baseQuantity:{gt:0}},select:{id:true}});
      if(remaining)await validateLocationMode(tx,companyId,locationId);
    }
    await tx.stockDocument.update({where:{id},data:{status:"REVERSED",reversedAt:new Date(),reversedByUserId:req.auth!.userId}});
    if (commercialReturn) {
      await writeAuditEvent(tx, { ...ctx(req), action: "trade.return_reverse", targetType: "TradeReturn",
        targetId: commercialReturn.id, outcome: "SUCCESS", metadata: { originalStockDocumentId: id, reversalStockDocumentId: created.id } });
    }
    const result=await rememberStockDocument(tx,companyId,"reverse",key,requestHash,created.id);
    await writeAuditEvent(tx,{...ctx(req),action:"inventory.document_reversed",targetType:"StockDocument",targetId:id,
      outcome:"SUCCESS",metadata:{reversalId:created.id,reason}});
    return result;
  });
  respond(res,req,{document:reversal},201);
});
for (const report of ["batches", "serials", "expiry"] as const) {
  route("get", `/inventory/${report}`, "inventory.view", async (req, res) => {
    const { q, skip, take } = listArgs(req);
    const filters = parseInventoryFilters(req.query);
    const { availableOnly } = z.object({
      availableOnly: z.enum(["true", "false"]).optional().transform(value => value === "true")
    }).parse(req.query);
    const result = await trackingReport({ ...filters, availableOnly, companyId: company(req), search: q.search, skip, take }, report);
    respond(res, req, { ...result, page: q.page, pageSize: take });
  });
}

route("get", "/inventory/valuation-policy", "inventory.view", async (req, res) => {
  const companyId = company(req);
  const [policy, posted] = await prisma.$transaction([
    prisma.company.findUniqueOrThrow({ where: { id: companyId }, select: { stockValuationMethod: true } }),
    prisma.stockDocument.findFirst({ where: { companyId, status: { not: "DRAFT" } }, select: { id: true } })
  ], { isolationLevel: "RepeatableRead" });
  respond(res, req, { ...policy, locked: Boolean(posted) });
});

route("patch", "/inventory/valuation-policy", "company.edit", async (req, res) => {
  const input = z.object({ stockValuationMethod: z.enum(["WEIGHTED_AVERAGE", "FIFO"]) }).parse(req.body);
  const companyId = company(req);
  if (req.header("X-Stock-Company") !== companyId) throw fail("X-Stock-Company is required.", 400, "COMPANY_REQUIRED");
  const policy = await authorizedStockWrite(req, ["company.edit"], async tx => {
    const where = { id: companyId };
    const select = { stockValuationMethod: true } as const;
    const current = await tx.company.findUniqueOrThrow({ where, select });
    const locked = Boolean(await tx.stockDocument.findFirst({
      where: { companyId, status: { not: "DRAFT" } }, select: { id: true }
    }));
    if (input.stockValuationMethod === current.stockValuationMethod) return { ...current, locked };
    if (locked) throw fail("The valuation method is locked by posted stock history.", 409, "VALUATION_METHOD_LOCKED");
    const updated = await tx.company.update({ where, data: input, select });
    await writeAuditEvent(tx, { ...ctx(req), action: "inventory.valuation_policy_changed", targetType: "Company",
      targetId: companyId, outcome: "SUCCESS", metadata: { previous: current.stockValuationMethod, next: updated.stockValuationMethod } });
    return { ...updated, locked: false };
  });
  respond(res, req, policy);
});
route("get", "/inventory/reservations", "inventory.view", async (req, res) => {
  const { q, skip, take } = listArgs(req);
  const filter = z.object({ itemId: safeText.optional(), locationId: safeText.optional() }).parse(req.query);
  const where: Prisma.StockReservationWhereInput = { companyId: company(req), ...filter,
    reference: q.search ? { contains: q.search, mode: "insensitive" } : undefined };
  const [rows, total] = await prisma.$transaction([
    prisma.stockReservation.findMany({ where, skip, take, orderBy: [{ createdAt: "desc" }, { id: "desc" }] }),
    prisma.stockReservation.count({ where })
  ], { isolationLevel: "RepeatableRead" });
  respond(res, req, { rows, total, page: q.page, pageSize: take });
});

route("post", "/inventory/reservations", "inventory.issue", async (req, res) => {
  const input = z.object({
    itemId: safeText, locationId: safeText, batchNumber: safeText.optional(),
    serialNumber: safeText.optional(), quantity: decimalText, reference: safeText
  }).parse(req.body);
  const companyId = company(req);
  if (req.header("X-Stock-Company") !== companyId) throw fail("X-Stock-Company is required.", 400, "COMPANY_REQUIRED");
  const quantity = bounded(roundQuantity(decimal(input.quantity)), 6);
  if (quantity.lte(0) || (input.serialNumber && !quantity.equals(1))) throw fail("Reservation quantity is invalid.");
  const reservation = await authorizedStockWrite(req, ["inventory.issue"], async tx => {
    const existing = await tx.stockReservation.findUnique({ where: { companyId_reference: { companyId, reference: input.reference } } });
    if (existing) {
      if (existing.itemId !== input.itemId || existing.locationId !== input.locationId ||
        existing.batchNumber !== (input.batchNumber ?? null) || existing.serialNumber !== (input.serialNumber ?? null) ||
        !existing.quantity.equals(quantity)) throw fail("This reference already holds different stock.", 409, "RESERVATION_REFERENCE_CONFLICT");
      return existing;
    }
    const location = await validateLocationMode(tx, companyId, input.locationId);
    if (location.stockCondition !== "AVAILABLE") throw fail("Retained stock cannot be reserved.", 409, "STOCK_CONDITION");
    const item = await tx.item.findFirst({ where: { companyId, id: input.itemId, active: true } });
    if (!item) throw fail("Active item not found.", 404);
    if (item.batchTracked !== Boolean(input.batchNumber) || item.serialTracked !== Boolean(input.serialNumber))
      throw fail("Reservation tracking details must match the item.");
    if (input.batchNumber) {
      const origin = await tx.stockLedgerEntry.findFirst({
        where: { companyId, itemId: input.itemId, line: { batchNumber: input.batchNumber } },
        orderBy: [{ document: { postingOrder: "asc" } }, { line: { lineNumber: "asc" } }],
        select: { line: { select: { expiresOn: true } }, company: { select: { timezone: true } } }
      });
      if (origin?.line.expiresOn && origin.line.expiresOn.toISOString().slice(0, 10) < businessDate(new Date(), origin.company.timezone))
        throw fail("Expired batches cannot be reserved.", 409, "STOCK_TRACKING_CONFLICT");
    }
    if ((await unreservedQuantity(tx, { companyId, ...input })).lt(quantity))
      throw fail("The reservation exceeds available stock.", 409, "INSUFFICIENT_AVAILABLE_STOCK");
    const created = await tx.stockReservation.create({ data: { ...input, quantity, companyId, createdByUserId: req.auth!.userId } });
    await writeAuditEvent(tx, { ...ctx(req), action: "inventory.stock_reserved", targetType: "StockReservation",
      targetId: created.id, outcome: "SUCCESS" });
    return created;
  });
  respond(res, req, { reservation }, 201);
});

route("post", "/inventory/reservations/:id/release", "inventory.issue", async (req, res) => {
  const companyId = company(req);
  if (req.header("X-Stock-Company") !== companyId) throw fail("X-Stock-Company is required.", 400, "COMPANY_REQUIRED");
  const reservation = await authorizedStockWrite(req, ["inventory.issue"], async tx => {
    const current = await tx.stockReservation.findFirst({ where: { companyId, id: String(req.params.id) } });
    if (!current) throw fail("Stock reservation not found.", 404);
    if (current.releasedAt) return current;
    const released = await tx.stockReservation.update({ where: { id: current.id }, data: { releasedAt: new Date(), releasedByUserId: req.auth!.userId } });
    await writeAuditEvent(tx, { ...ctx(req), action: "inventory.reservation_released", targetType: "StockReservation",
      targetId: released.id, outcome: "SUCCESS" });
    return released;
  });
  respond(res, req, { reservation });
});

route("get", "/inventory/balances", "inventory.view", async (req, res) => {
  const { q, skip, take } = listArgs(req);
  const filters = parseInventoryFilters(req.query);
  const where: Prisma.StockBalanceWhereInput = {
    companyId: company(req), itemId: filters.itemId, locationId: filters.locationId,
    item: { categoryId: filters.categoryId, OR: q.search ? [
      { name: { contains: q.search, mode: "insensitive" } }, { code: { contains: q.search, mode: "insensitive" } }
    ] : undefined },
    location: locationFilter(filters)
  };
  const paginated = req.query.page !== undefined || req.query.pageSize !== undefined;
  const { balances, total } = await prisma.$transaction(async tx => {
    const [pageRows, total] = await Promise.all([
      tx.stockBalance.findMany({
        where, ...(paginated ? { skip, take } : {}), include: { item: true, location: true },
        orderBy: [{ item: { name: filters.sort } }, { location: { code: "asc" } }, { id: "asc" }]
      }),
      tx.stockBalance.count({ where })
    ]);
    if (pageRows.length === 0) return { balances: [], total };
    const scope = {
      companyId: company(req),
      OR: paginated ? pageRows.map(({itemId, locationId}) => ({itemId, locationId})) : undefined
    };
    const [holds, openings, inward, outward] = await Promise.all([
      tx.stockReservation.groupBy({
        by: ["itemId", "locationId"], where: { ...scope, releasedAt: null }, _sum: { quantity: true }
      }),
      tx.stockLedgerEntry.groupBy({
        by: ["itemId", "locationId"], where: { ...scope, entryType: "OPENING" }, _sum: { signedBaseQuantity: true }
      }),
      tx.stockLedgerEntry.groupBy({
        by: ["itemId", "locationId"],
        where: { ...scope, entryType: { not: "OPENING" }, signedBaseQuantity: { gt: 0 } },
        _sum: { signedBaseQuantity: true }
      }),
      tx.stockLedgerEntry.groupBy({
        by: ["itemId", "locationId"], where: { ...scope, signedBaseQuantity: { lt: 0 } }, _sum: { signedBaseQuantity: true }
      })
    ]);
    const key = (row: { itemId: string; locationId: string }) => JSON.stringify([row.itemId, row.locationId]);
    const reserved = new Map(holds.map(row => [key(row), row._sum.quantity ?? decimal(0)]));
    const groupAmounts = (rows: typeof openings) => new Map(rows.map(row => [key(row), row._sum.signedBaseQuantity?.abs() ?? decimal(0)]));
    const openingAmounts = groupAmounts(openings);
    const inwardAmounts = groupAmounts(inward);
    const outwardAmounts = groupAmounts(outward);
    const balances = pageRows.map(row => {
      const id = key(row);
      const openingQuantity = openingAmounts.get(id) ?? decimal(0);
      const totalOutward = outwardAmounts.get(id) ?? decimal(0);
      const reservedQuantity = reserved.get(id) ?? decimal(0);
      return { ...row, openingQuantity, totalOutward,
        totalInward: inwardAmounts.get(id) ?? decimal(0),
        closingQuantity: row.baseQuantity, reservedQuantity, availableQuantity: row.location.stockCondition === "AVAILABLE" ? row.baseQuantity.minus(reservedQuantity) : decimal(0),
        damagedQuantity: row.location.stockCondition === "DAMAGED" ? row.baseQuantity : decimal(0),
        rejectedQuantity: row.location.stockCondition === "REJECTED" ? row.baseQuantity : decimal(0),
        inTransitQuantity: row.location.stockCondition === "TRANSIT" ? row.baseQuantity : decimal(0)
      };
    });
    return { balances, total };
  }, { isolationLevel: "RepeatableRead" });
  respond(res, req, { balances, total, page: q.page, pageSize: paginated ? take : total });
});
const reorderInput = z.object({
  itemId: safeText, warehouseId: safeText.optional(),
  minimumStock: decimalText, maximumStock: decimalText.nullable(),
  reorderLevel: decimalText, reorderQuantity: decimalText, safetyStock: decimalText,
  leadTimeDays: z.number().int().min(0).max(3650)
});

route("patch", "/inventory/reorder", "items.manage", async (req, res) => {
  const { itemId, warehouseId, ...values } = reorderInput.parse(req.body);
  const companyId = company(req);
  if (req.header("X-Stock-Company") !== companyId) throw fail("X-Stock-Company is required.", 400, "COMPANY_REQUIRED");
  const amount = (value: string) => {
    const parsed = decimal(value);
    if (parsed.isNegative()) throw fail("Reorder quantities cannot be negative.");
    return bounded(roundQuantity(parsed), 6);
  };
  const policy: ReorderPolicy = {
    minimumStock: amount(values.minimumStock), maximumStock: values.maximumStock === null ? null : amount(values.maximumStock),
    reorderLevel: amount(values.reorderLevel), reorderQuantity: amount(values.reorderQuantity),
    safetyStock: amount(values.safetyStock), leadTimeDays: values.leadTimeDays
  };
  if (policy.maximumStock?.lt(reorderThreshold(policy))) throw fail("Maximum stock must cover the reorder threshold.");
  const updated = await authorizedStockWrite(req, ["items.manage"], async tx => {
    const item = await tx.item.findFirst({ where: { id: itemId, companyId, active: true }, select: { id: true } });
    if (!item) throw fail("Active item not found.", 404);
    if (warehouseId && !await tx.warehouseLocation.findFirst({ where: { id: warehouseId, companyId, type: "WAREHOUSE", active: true } })) {
      throw fail("Active warehouse not found.", 404);
    }
    const scope = warehouseId ? { companyId, itemId, warehouseId } : null;
    const result = scope ? await tx.warehouseReorderPolicy.upsert({
      where: { companyId_itemId_warehouseId: scope }, create: { ...scope, ...policy }, update: policy
    }) : await tx.item.update({ where: { id: item.id }, data: policy });
    await writeAuditEvent(tx, { ...ctx(req), action: "inventory.reorder_policy_updated", targetType: "Item",
      targetId: itemId, outcome: "SUCCESS", metadata: { warehouseId: warehouseId ?? null } });
    return result;
  });
  respond(res, req, { policy: updated });
});

route("get", "/inventory/reorder", "inventory.reports.view", async (req, res) => {
  const { q, skip, take } = listArgs(req);
  const companyId = company(req);
  const filters = parseInventoryFilters(req.query);
  const { warehouseId, categoryId, itemId } = filters;
  const availabilityScope = { ...locationFilter(filters), id: filters.locationId, stockCondition: "AVAILABLE" as const };
  const where: Prisma.ItemWhereInput = {
    companyId, active: true, categoryId, id: itemId,
    OR: q.search ? [{ code: { contains: q.search, mode: "insensitive" } }, { name: { contains: q.search, mode: "insensitive" } }] : undefined
  };
  const [items, total] = await prisma.$transaction([
    prisma.item.findMany({
      where, skip, take, orderBy: [{ name: filters.sort }, { id: "asc" }],
      include: {
        balances: { where: { location: availabilityScope }, select: { baseQuantity: true } },
        reorderPolicies: { where: { warehouseId }, take: warehouseId ? 1 : 0 },
        stockReservations: { where: { releasedAt: null, location: availabilityScope }, select: { quantity: true } }
      }
    }), prisma.item.count({ where })
  ], { isolationLevel: "RepeatableRead" });
  const rows = items.map(({ balances, reorderPolicies, stockReservations, ...item }) => {
    const policy = reorderPolicies.find(row => row.warehouseId === warehouseId) ?? item;
    const onHandQuantity = balances.reduce((sum, row) => sum.plus(row.baseQuantity), decimal(0));
    const reservedQuantity = stockReservations.reduce((sum, row) => sum.plus(row.quantity), decimal(0));
    const availableQuantity = onHandQuantity.minus(reservedQuantity);
    return {
      id: item.id, item: item.name, code: item.code, availableQuantity, onHandQuantity, reservedQuantity, ...reorderRecommendation(availableQuantity, policy),
      minimumStock: policy.minimumStock, maximumStock: policy.maximumStock, reorderLevel: policy.reorderLevel,
      reorderQuantity: policy.reorderQuantity, safetyStock: policy.safetyStock, leadTimeDays: policy.leadTimeDays,
      warehouseId: warehouseId ?? null, policyScope: policy === item ? "COMPANY" : "WAREHOUSE"
    };
  });
  respond(res, req, { rows, total, page: q.page, pageSize: take });
});
async function availableItems(tx: Prisma.TransactionClient, companyId: string) {
  const items = await tx.item.findMany({
    where: { companyId, active: true }, orderBy: [{ name: "asc" }, { id: "asc" }],
    include: { balances: { include: { location: true } }, stockReservations: { where: { releasedAt: null }, select: { quantity: true } } }
  });
  return items.map(({ stockReservations, ...item }) => {
    const baseQuantity = item.balances.reduce((total, row) => total.plus(row.baseQuantity), decimal(0));
    const sellable = item.balances.filter(row => row.location.stockCondition === "AVAILABLE")
      .reduce((total, row) => total.plus(row.baseQuantity), decimal(0));
    const availableQuantity = stockReservations.reduce((total, row) => total.minus(row.quantity), sellable);
    return { item, baseQuantity, availableQuantity, ...reorderRecommendation(availableQuantity, item) };
  });
}

route("get", "/inventory/summary", "inventory.reports.view", async (req, res) => {
  const companyId = company(req);
  const [sum, rows, count] = await prisma.$transaction(tx => Promise.all([
    tx.stockBalance.aggregate({ where: { companyId }, _sum: { inventoryValue: true } }),
    availableItems(tx, companyId),
    tx.stockBalance.count({ where: { companyId } })
  ]), { isolationLevel: "RepeatableRead" });
  respond(res, req, {
    totalInventoryValue: sum._sum.inventoryValue ?? decimal(0), trackedItemLocations: count,
    lowStock: rows.filter(row => row.status === "LOW_STOCK").length,
    outOfStock: rows.filter(row => row.status === "OUT_OF_STOCK").length
  });
});
route("get", "/inventory/low-stock", "inventory.reports.view", async (req, res) => {
  const rows = await availableItems(prisma, company(req));
  const alerts = rows.filter(row => row.status !== "OK").map(row => ({ ...row, outOfStock: row.status === "OUT_OF_STOCK" }));
  respond(res, req, { alerts });
});
route("get", "/inventory/ledger", "inventory.view", async (req, res) => {
  const { q, skip, take } = listArgs(req);
  const { where, orderBy } = ledgerFilters(company(req), req.query);
  const [entries, total] = await prisma.$transaction([
    prisma.stockLedgerEntry.findMany({ where, skip, take, orderBy, include: { item: true, location: true, document: true, line: true, fifoAllocations: true } }),
    prisma.stockLedgerEntry.count({ where })
  ], { isolationLevel: "RepeatableRead" });
  respond(res, req, { entries, total, page: q.page, pageSize: take });
});
route("get", "/inventory/reconciliation", "inventory.reconcile", async (req,res)=>{const discrepancies=await prisma.$transaction(tx=>reconciliation(tx,company(req)),{isolationLevel:"RepeatableRead"});respond(res,req,{balanced:discrepancies.length===0,discrepancies});});
const movementReports = {
  receipts: "RECEIPT", issues: "ISSUE", transfers: "TRANSFER", adjustments: "ADJUSTMENT",
  "opening-stock": "OPENING", reversals: "REVERSAL"
} as const;

route("get", "/inventory/reports/:report", "inventory.reports.view", async (req, res) => {
  const report = z.enum([
    "stock-summary", "by-item", "by-category", "by-warehouse", "by-bin", "receipts", "issues", "transfers",
    "adjustments", "opening-stock", "reversals", "movement", "valuation", "physical-counts", "damaged-rejected",
    "batches", "serials", "expiry", "fifo-ageing", "weighted-ageing", "historical-balances", "reorder"
  ]).parse(req.params.report);
  const companyId = company(req);
  const { q, skip, take } = listArgs(req);
  const filters = parseInventoryFilters(req.query);
  const context = { ...filters, companyId, skip, take, search: q.search };
  if (report === "batches" || report === "serials" || report === "expiry") {
    const result = await trackingReport(context, report);
    respond(res, req, { ...result, page: q.page, pageSize: take });
    return;
  }
  if (report === "historical-balances" || report === "weighted-ageing") {
    const result = await historicalReport(companyId, req.query, skip, take, report === "weighted-ageing");
    respond(res, req, { ...result, page: q.page, pageSize: take });
    return;
  }
  if (report === "fifo-ageing") {
    const result = await fifoAgeing({ ...context, asOf: filters.to });
    respond(res, req, { ...result, page: q.page, pageSize: take });
    return;
  }
  if (report === "reorder") {
    const availabilityScope = { ...locationFilter(filters), id: filters.locationId, stockCondition: "AVAILABLE" as const };
    const rows = await prisma.item.findMany({
      where: { companyId, active: true, id: filters.itemId, categoryId: filters.categoryId },
      include: {
        balances: { where: { location: availabilityScope }, select: { baseQuantity: true } },
        reorderPolicies: { where: { warehouseId: filters.warehouseId }, take: filters.warehouseId ? 1 : 0 },
        stockReservations: { where: { releasedAt: null, location: availabilityScope }, select: { quantity: true } }
      },
      orderBy: [{ name: filters.sort }, { id: "asc" }]
    });
    const recommendations = rows.map(item => {
      const onHand = item.balances.reduce((sum, row) => sum.plus(row.baseQuantity), decimal(0));
      const available = item.stockReservations.reduce((sum, row) => sum.minus(row.quantity), onHand);
      const policy = item.reorderPolicies.find(row => row.warehouseId === filters.warehouseId) ?? item;
      return { id: item.id, item: item.name, available, ...reorderRecommendation(available, policy) };
    }).filter(row => row.status !== "OK" && (!q.search || row.item.toLowerCase().includes(q.search.toLowerCase())));
    respond(res, req, { rows: recommendations.slice(skip, skip + take), total: recommendations.length, page: q.page, pageSize: take });
    return;
  }
  const summary = report === "stock-summary" || report === "by-item" || report === "by-category" ||
    report === "by-warehouse" || report === "by-bin";
  if (summary) {
    const where: Prisma.StockBalanceWhereInput = {
      companyId, itemId: filters.itemId, locationId: filters.locationId,
      item: { categoryId: filters.categoryId, OR: q.search ? [
        { name: { contains: q.search, mode: "insensitive" } }, { code: { contains: q.search, mode: "insensitive" } }
      ] : undefined },
      location: { ...locationFilter(filters), type: report === "by-bin" ? "BIN" : undefined }
    };
    if (report === "stock-summary") {
      const [rows, total] = await prisma.$transaction([
        prisma.stockBalance.findMany({ where, skip, take, include: { item: true, location: true }, orderBy: [{ item: { name: filters.sort } }, { id: "asc" }] }),
        prisma.stockBalance.count({ where })
      ], { isolationLevel: "RepeatableRead" });
      respond(res, req, { rows, total, page: q.page, pageSize: take });
      return;
    }
    const balances = await prisma.stockBalance.findMany({
      where, include: { item: { include: { category: true, baseUnit: true } }, location: true }
    });
    const warehouses = report === "by-warehouse" ? await prisma.warehouseLocation.findMany({
      where: { companyId, type: "WAREHOUSE" }, select: { id: true, name: true }
    }) : [];
    const warehouseNames = new Map(warehouses.map(row => [row.id, row.name]));
    const groups = new Map<string, { id: string; label: string; unit: string; quantity: Prisma.Decimal; value: Prisma.Decimal }>();
    for (const row of balances) {
      const [groupId, label] = report === "by-item" ? [row.itemId, `${row.item.code} · ${row.item.name}`] :
        report === "by-category" ? [row.item.categoryId ?? "", row.item.category?.name ?? "Uncategorized"] :
        report === "by-warehouse" ? [row.location.warehouseId, warehouseNames.get(row.location.warehouseId) ?? row.location.warehouseId] :
        [row.locationId, row.location.name];
      const id = JSON.stringify([groupId, row.item.baseUnitId]);
      const group = groups.get(id) ?? { id, label, unit: row.item.baseUnit.symbol, quantity: decimal(0), value: decimal(0) };
      group.quantity = group.quantity.plus(row.baseQuantity);
      group.value = group.value.plus(row.inventoryValue);
      groups.set(id, group);
    }
    const rows = [...groups.values()].sort((a, b) => (filters.sort === "asc" ? 1 : -1) * a.label.localeCompare(b.label) || a.unit.localeCompare(b.unit) || a.id.localeCompare(b.id));
    respond(res, req, { rows: rows.slice(skip, skip + take), total: rows.length, page: q.page, pageSize: take });
    return;
  }

  const fixedType = movementReports[report as keyof typeof movementReports];
  const type = fixedType ?? filters.type;
  const { where, orderBy } = ledgerFilters(companyId, { ...req.query, type });
  if (fixedType && filters.type && fixedType !== filters.type) {
    respond(res, req, { rows: [], total: 0, page: q.page, pageSize: take });
    return;
  }
  if (report === "physical-counts") {
    const filter = filters;
    const scope: Prisma.StockDocumentLineWhereInput = {
      companyId, itemId: filter.itemId, locationId: filter.locationId, batchNumber: filter.batchNumber, serialNumber: filter.serialNumber,
      item: { categoryId: filter.categoryId },
      location: locationFilter(filter),
      document: { movementKind: "PHYSICAL_COUNT", type: filter.type, status: { not: "DRAFT" },
        financialYearId: filter.financialYearId, effectiveDate: { gte: filter.from, lte: filter.to } },
      OR: filter.search ? [
        { document: { documentNumber: { contains: filter.search, mode: "insensitive" } } },
        { document: { referenceNumber: { contains: filter.search, mode: "insensitive" } } },
        { item: { name: { contains: filter.search, mode: "insensitive" } } },
        { item: { code: { contains: filter.search, mode: "insensitive" } } }
      ] : undefined
    };
    const [counts, total] = await prisma.$transaction([
      prisma.stockDocumentLine.findMany({ where: scope, skip, take, include: { item: true, location: true, document: true },
        orderBy: [{ document: { effectiveDate: filter.sort } }, { document: { postingOrder: filter.sort } }, { lineNumber: "asc" }] }),
      prisma.stockDocumentLine.count({ where: scope })
    ], { isolationLevel: "RepeatableRead" });
    const rows = counts.map(line => ({
      id: line.id, date: line.document.effectiveDate, document: line.document.documentNumber, item: line.item.name,
      location: line.location.name, systemQuantity: line.systemQuantity, physicalQuantity: line.physicalQuantity,
      quantity: line.baseQuantity, status: line.document.status, batchNumber: line.batchNumber, serialNumber: line.serialNumber,
      recordedBy: line.document.createdByUserId, recordedAt: line.document.createdAt, verifiedBy: line.document.postedByUserId,
      verifiedAt: line.document.postedAt, referenceNumber: line.document.referenceNumber
    }));
    respond(res, req, { rows, total, page: q.page, pageSize: take });
    return;
  }
  if (report === "damaged-rejected") where.AND = [{ OR: [
    { location: { stockCondition: { in: ["DAMAGED", "REJECTED"] } } },
    { document: { movementKind: { in: ["DAMAGED", "REJECTED", "EXPIRED", "WRITE_OFF"] } } }
  ] }];
  const [entries, total] = await prisma.$transaction([
    prisma.stockLedgerEntry.findMany({ where, skip, take, orderBy, include: { item: true, location: true, document: true, line: true } }),
    prisma.stockLedgerEntry.count({ where })
  ], { isolationLevel: "RepeatableRead" });
  const rows = entries.map(({ id, item, location, document, line, ...entry }) => ({
    id, date: entry.effectiveDate, document: document.documentNumber, item: item.name, location: location.name,
    quantity: entry.signedBaseQuantity, value: entry.signedInventoryValue, movement: document.movementKind ?? entry.entryType,
    unitCost: entry.unitCost, valuationMethod: entry.valuationMethod, batchNumber: line.batchNumber, serialNumber: line.serialNumber,
    systemQuantity: line.systemQuantity, physicalQuantity: line.physicalQuantity, status: document.status
  }));
  respond(res, req, { rows, total, page: q.page, pageSize: take });
});

function businessDate(now:Date,timezone:string){const parts=new Intl.DateTimeFormat("en-CA",{timeZone:timezone,year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(now);const p=Object.fromEntries(parts.map(x=>[x.type,x.value]));return `${p.year}-${p.month}-${p.day}`;}
const idempotencyKey=z.string().min(8).max(128);

function bounded(value:Prisma.Decimal,scale:number){
  if(value.abs().gte(new Prisma.Decimal(10).pow(20-scale)))
    throw fail("Value exceeds inventory decimal precision.",400,"DECIMAL_RANGE");
  return value;
}

function inventoryWrite<T>(companyId:string,work:(tx:Prisma.TransactionClient)=>Promise<T>){
  return stockCompanyTransaction(companyId, async tx => {
    const active = await tx.company.findFirst({ where: { id: companyId, active: true, archivedAt: null }, select: { id: true } });
    if (!active) throw fail("Company is no longer active.", 409, "COMPANY_CHANGED");
    return work(tx);
  });
}

function authorizedStockWrite<T>(req: Parameters<typeof company>[0], permissions: string[], work: (tx: Prisma.TransactionClient) => Promise<T>) {
  const companyId = company(req);
  const auth = req.auth!;
  return inventoryWrite(companyId, async tx => {
    const session = await tx.authSession.findFirst({
      where: { id: auth.sessionId, userId: auth.userId, activeCompanyId: companyId, revokedAt: null, expiresAt: { gt: new Date() } },
      select: { id: true }
    });
    if (!session) throw fail("The active session company has changed.", 409, "COMPANY_CHANGED");
    const [firstPermission, ...additionalPermissions] = permissions;
    const membership = await assertActiveCompanyPermission(tx, auth.userId, companyId, firstPermission);
    const granted = new Set(membership.role.permissions.map(link => link.permission.key));
    if (additionalPermissions.some(permission => !granted.has(permission))) throw fail("Stock permission was revoked.", 403, "FORBIDDEN");
    return work(tx);
  });
}

async function validateTrackedMovement(
  tx: Prisma.TransactionClient, companyId: string, lineId: string, locationId: string, quantity: Prisma.Decimal
) {
  const [tracking] = await tx.$queryRaw<{ rejection: string | null }[]>`
    SELECT stockerp_tracking_error(${companyId}, ${lineId}, ${locationId}, ${quantity}) AS rejection
  `;
  if (tracking.rejection) throw fail(tracking.rejection, 409, "STOCK_TRACKING_CONFLICT");
}

async function recordMovement(
  tx: Prisma.TransactionClient,
  movement: Prisma.StockLedgerEntryUncheckedCreateInput,
  errorCode: "INSUFFICIENT_STOCK" | "REVERSAL_UNSAFE"
) {
  const { companyId, itemId, locationId, signedBaseQuantity, signedInventoryValue } = movement;
  const quantity = decimal(String(signedBaseQuantity));
  if (quantity.isNegative()) {
    const line = await tx.stockDocumentLine.findUniqueOrThrow({
      where: { id: movement.lineId }, select: { batchNumber: true, serialNumber: true }
    });
    if ((await unreservedQuantity(tx, { companyId, itemId, locationId, ...line })).lt(quantity.abs()))
      throw fail("The movement exceeds unreserved stock at this location.", 409,
        errorCode === "REVERSAL_UNSAFE" ? errorCode : "INSUFFICIENT_AVAILABLE_STOCK");
  }
  if (!quantity.isNegative() || movement.entryType === "REVERSAL") {
    await validateTrackedMovement(tx, companyId, movement.lineId, locationId, quantity);
  }
  await applyBalanceDelta(tx, { companyId, itemId, locationId }, quantity, decimal(String(signedInventoryValue)), errorCode);
  await tx.stockLedgerEntry.create({ data: movement });
}

async function applyBalanceDelta(
  tx:Prisma.TransactionClient,
  key:{companyId:string;itemId:string;locationId:string},
  quantity:Prisma.Decimal,
  value:Prisma.Decimal,
  errorCode:"INSUFFICIENT_STOCK"|"REVERSAL_UNSAFE"
){
  const where={companyId_itemId_locationId:key};
  const balance=await tx.stockBalance.findUnique({where});
  const baseQuantity=bounded((balance?.baseQuantity??new Prisma.Decimal(0)).plus(quantity),6);
  if(baseQuantity.lt(0))throw fail("Stock balance cannot be negative.",409,errorCode);
  const inventoryValue=bounded((balance?.inventoryValue??new Prisma.Decimal(0)).plus(value),2);
  bounded(value,2);
  // A negative INSERT candidate fails the CHECK even if ON CONFLICT would update an existing row.
  if(balance)await tx.stockBalance.update({where,data:{baseQuantity,inventoryValue}});
  else await tx.stockBalance.create({data:{...key,baseQuantity,inventoryValue}});
}

async function latestMovementDate(tx:Prisma.TransactionClient,companyId:string,itemIds:string[]){
  const result=await tx.stockLedgerEntry.aggregate({where:{companyId,itemId:{in:itemIds}},_max:{effectiveDate:true}});
  return result._max.effectiveDate;
}

async function activeLocation(tx:Prisma.TransactionClient,companyId:string,locationId:string){
  const where={companyId,active:true};
  const location=await tx.warehouseLocation.findFirst({where:{...where,id:locationId}});
  if(!location)throw fail("Stock location is inactive or unavailable.",409,"LOCATION_INACTIVE");
  let parentId=location.parentId;
  while(parentId){
    const parent=await tx.warehouseLocation.findFirst({where:{...where,id:parentId}});
    if(!parent)throw fail("A stock location ancestor is inactive or unavailable.",409,"LOCATION_INACTIVE");
    parentId=parent.parentId;
  }
  return location;
}

async function assertLocationCanDeactivate(tx:Prisma.TransactionClient,companyId:string,id:string){
  const descendants=await tx.$queryRaw<{id:string}[]>`
    WITH RECURSIVE subtree AS (
      SELECT id FROM "WarehouseLocation" WHERE id=${id} AND "companyId"=${companyId}
      UNION
      SELECT loc.id FROM "WarehouseLocation" loc JOIN subtree s ON loc."parentId"=s.id WHERE loc."companyId"=${companyId}
    )
    SELECT id FROM subtree`;
  const inSubtree={in:descendants.map(location=>location.id)};
  const stock=await tx.stockBalance.findFirst({where:{companyId,locationId:inSubtree,baseQuantity:{not:0}}});
  const draft=await tx.stockDocumentLine.findFirst({where:{companyId,document:{status:"DRAFT"},
    OR:[{locationId:inSubtree},{destinationLocationId:inSubtree}]}});
  if(stock||draft)throw fail("Location subtree contains stock or draft references.",409,"LOCATION_IN_USE");
}

async function validateConditionChange(
  tx: Prisma.TransactionClient, location: { id: string; companyId: string; type: string; stockCondition: string },
  condition?: string
) {
  if (!condition || condition === location.stockCondition) return;
  if (!["WAREHOUSE", "BIN"].includes(location.type)) throw fail("Only stock locations can have a storage condition.");
  if (await tx.stockLedgerEntry.findFirst({ where: { companyId: location.companyId, locationId: location.id }, select: { id: true } }))
    throw fail("Posted history fixes the storage condition. Move stock to a separate location.", 409, "STOCK_CONDITION_LOCKED");
}

async function validateLocationMode(tx:Prisma.TransactionClient,companyId:string,locationId:string){
  const location=await activeLocation(tx,companyId,locationId);
  const direct=await tx.stockBalance.findFirst({where:{companyId,locationId:location.warehouseId,baseQuantity:{not:0}}});
  const bin=await tx.stockBalance.findFirst({where:{companyId,baseQuantity:{not:0},location:{companyId,warehouseId:location.warehouseId,type:"BIN"}}});
  if(location.type==="WAREHOUSE"&&bin||location.type==="BIN"&&direct)
    throw fail("Direct warehouse and bin stock cannot coexist.",409,"MIXED_LOCATION_STOCK");
  return location;
}
async function reconciliation(db: any, companyId:string){const ledger=await db.stockLedgerEntry.groupBy({by:["itemId","locationId"],where:{companyId},_sum:{signedBaseQuantity:true,signedInventoryValue:true}});const balances=await db.stockBalance.findMany({where:{companyId}});const keys=new Set([...ledger.map((r:any)=>r.itemId+"|"+r.locationId),...balances.map((r:any)=>r.itemId+"|"+r.locationId)]);const byKey=new Map(balances.map((r:any)=>[r.itemId+"|"+r.locationId,r]));const sums=new Map(ledger.map((r:any)=>[r.itemId+"|"+r.locationId,r]));const result:any[]=[];for(const key of keys){const [itemId,locationId]=key.split("|");const l:any=sums.get(key),b:any=byKey.get(key);const qty=l?l._sum.signedBaseQuantity??new Prisma.Decimal(0):new Prisma.Decimal(0),value=l?l._sum.signedInventoryValue??new Prisma.Decimal(0):new Prisma.Decimal(0);const bq=b?.baseQuantity??new Prisma.Decimal(0),bv=b?.inventoryValue??new Prisma.Decimal(0);if(!qty.equals(bq)||!value.equals(bv))result.push({itemId,locationId,ledgerQuantity:qty.toString(),balanceQuantity:bq.toString(),ledgerValue:value.toString(),balanceValue:bv.toString(),missingProjection:!!l&&!b,unexpectedProjection:!!b&&!l});}return result;}
