import { Prisma } from "../../database/generated";

type TrackingScope = { companyId: string; itemId: string; locationId: string; batchNumber?: string | null; serialNumber?: string | null };

export async function unreservedQuantity(
  tx: Prisma.TransactionClient,
  scope: TrackingScope
) {
  const [row] = await tx.$queryRaw<{ quantity: Prisma.Decimal }[]>`
    SELECT stockerp_unreserved_quantity(
      ${scope.companyId}, ${scope.itemId}, ${scope.locationId},
      ${scope.batchNumber ?? null}::text, ${scope.serialNumber ?? null}::text
    ) AS quantity
  `;
  return row.quantity;
}


export async function trackingQuantity(tx: Prisma.TransactionClient, scope: TrackingScope) {
  const [row] = await tx.$queryRaw<{ quantity: Prisma.Decimal }[]>`
    SELECT stockerp_tracking_quantity(
      ${scope.companyId}, ${scope.itemId}, ${scope.locationId},
      ${scope.batchNumber ?? null}::text, ${scope.serialNumber ?? null}::text
    ) AS quantity
  `;
  return row.quantity;
}
