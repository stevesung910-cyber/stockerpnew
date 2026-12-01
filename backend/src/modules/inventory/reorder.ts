import { Prisma } from "../../database/generated";

const zero = new Prisma.Decimal(0);

export type ReorderPolicy = {
  minimumStock: Prisma.Decimal;
  maximumStock: Prisma.Decimal | null;
  reorderLevel: Prisma.Decimal;
  reorderQuantity: Prisma.Decimal;
  safetyStock: Prisma.Decimal;
  leadTimeDays: number;
};

export function reorderThreshold(policy: ReorderPolicy) {
  return Prisma.Decimal.max(policy.minimumStock, policy.reorderLevel, policy.safetyStock);
}

export function reorderRecommendation(available: Prisma.Decimal, policy: ReorderPolicy) {
  const threshold = reorderThreshold(policy);
  const status = available.lte(0) ? "OUT_OF_STOCK" : available.lte(threshold) ? "LOW_STOCK" : "OK";
  let recommendedQuantity = zero;
  if (status !== "OK") {
    const target = policy.maximumStock ?? threshold;
    const quantity = policy.reorderQuantity.gt(0) ? policy.reorderQuantity : target.minus(available);
    recommendedQuantity = Prisma.Decimal.max(zero, threshold.minus(available), quantity);
    if (policy.maximumStock !== null) {
      recommendedQuantity = Prisma.Decimal.min(recommendedQuantity, Prisma.Decimal.max(zero, target.minus(available)));
    }
  }
  return { status, recommendedQuantity };
}
