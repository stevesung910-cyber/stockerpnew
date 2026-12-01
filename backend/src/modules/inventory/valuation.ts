import { Prisma } from "../../database/generated";

export const CURRENCY_SCALE = 2;
export const UNIT_COST_SCALE = 8;
export const QUANTITY_SCALE = 6;
export const ROUNDING_MODE = Prisma.Decimal.ROUND_HALF_UP;
// Two NUMERIC(20,*) operands can produce up to 40 significant digits.
const InventoryDecimal = Prisma.Decimal.clone({ precision: 48 });


export function roundCurrency(value: Prisma.Decimal): Prisma.Decimal {
  return value.toDecimalPlaces(CURRENCY_SCALE, ROUNDING_MODE);
}

export function roundQuantity(value: Prisma.Decimal): Prisma.Decimal {
  return value.toDecimalPlaces(QUANTITY_SCALE, ROUNDING_MODE);
}

export function roundUnitCost(value: Prisma.Decimal): Prisma.Decimal {
  return value.toDecimalPlaces(UNIT_COST_SCALE, ROUNDING_MODE);
}

export function movingAverageCost(quantity: Prisma.Decimal, value: Prisma.Decimal): Prisma.Decimal | null {
  if (quantity.lte(0)) return null;
  return new InventoryDecimal(value).div(quantity);
}

export function receiptValue(quantity: Prisma.Decimal, unitCost: Prisma.Decimal): Prisma.Decimal {
  return roundCurrency(new InventoryDecimal(quantity).mul(roundUnitCost(unitCost)));
}

export function issueValue(quantity: Prisma.Decimal, averageCost: Prisma.Decimal): Prisma.Decimal {
  return receiptValue(quantity, averageCost);
}

export function convertQuantity(entered: Prisma.Decimal, factor: Prisma.Decimal): Prisma.Decimal {
  return roundQuantity(new InventoryDecimal(entered).mul(factor));
}

export async function fifoIssueValue(
  tx: Prisma.TransactionClient,
  key: { companyId: string; itemId: string; locationId: string },
  quantity: Prisma.Decimal,
  tracking: { batchNumber: string | null; serialNumber: string | null }
) {
  const [row] = await tx.$queryRaw<{ value: Prisma.Decimal }[]>`
    SELECT sum(value)::numeric AS value
    FROM stockerp_fifo_pick(${key.companyId}, ${key.itemId}, ${key.locationId}, ${quantity}, ${tracking.batchNumber}::text, ${tracking.serialNumber}::text)
  `;
  return row.value;
}
