import { z } from "zod";
import type { Prisma } from "../../database/generated";

const entryTypes = ["OPENING", "RECEIPT", "ISSUE", "TRANSFER", "ADJUSTMENT", "REVERSAL"] as const;
const ledgerQuery = z.object({
  itemId: z.string().max(200).optional(),
  categoryId: z.string().max(200).optional(),
  locationId: z.string().max(200).optional(),
  warehouseId: z.string().max(200).optional(),
  parentLocationId: z.string().max(200).optional(),
  financialYearId: z.string().max(200).optional(),
  batchNumber: z.string().max(200).optional(),
  serialNumber: z.string().max(200).optional(),
  movementKind: z.string().max(200).optional(),
  type: z.enum(entryTypes).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  search: z.string().trim().max(100).optional(),
  sort: z.enum(["asc", "desc"]).default("desc")
}).refine(query => !query.from || !query.to || query.from <= query.to, { message: "Start date must be on or before end date." });

export const parseInventoryFilters = (input: unknown) => ledgerQuery.parse(input);

export function locationFilter(query: ReturnType<typeof parseInventoryFilters>): Prisma.WarehouseLocationWhereInput {
  return {
    warehouseId: query.warehouseId,
    OR: query.parentLocationId ? [
      { id: query.parentLocationId }, { parentId: query.parentLocationId }, { parent: { parentId: query.parentLocationId } }
    ] : undefined
  };
}

export function ledgerFilters(companyId: string, input: unknown) {
  const query = ledgerQuery.parse(input);
  const where: Prisma.StockLedgerEntryWhereInput = {
    companyId,
    itemId: query.itemId,
    locationId: query.locationId,
    entryType: query.type,
    line: { batchNumber: query.batchNumber, serialNumber: query.serialNumber },
    item: query.categoryId ? { categoryId: query.categoryId } : undefined,
    location: locationFilter(query),
    document: {
      financialYearId: query.financialYearId,
      movementKind: query.movementKind
    },
    effectiveDate: { gte: query.from, lte: query.to },
    OR: query.search ? [
      { document: { documentNumber: { contains: query.search, mode: "insensitive" } } },
      { document: { referenceNumber: { contains: query.search, mode: "insensitive" } } },
      { item: { name: { contains: query.search, mode: "insensitive" } } },
      { item: { code: { contains: query.search, mode: "insensitive" } } }
    ] : undefined
  };
  const orderBy: Prisma.StockLedgerEntryOrderByWithRelationInput[] = [
    { effectiveDate: query.sort }, { document: { postingOrder: query.sort } },
    { line: { lineNumber: query.sort } }, { signedBaseQuantity: query.sort }, { id: query.sort }
  ];
  return { where, orderBy };
}
