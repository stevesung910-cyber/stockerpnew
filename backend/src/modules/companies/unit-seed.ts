import type { Prisma } from "../../database/generated";
import { STANDARD_UNITS } from "./unit-catalogue";

export async function seedCompanyUnits(
  tx: Prisma.TransactionClient,
  companyId: string,
): Promise<void> {
  await tx.unitOfMeasure.createMany({
    data: STANDARD_UNITS.map((unit) => ({
      companyId,
      code: unit.code,
      name: unit.name,
      symbol: unit.symbol,
      category: unit.category,
      factorToCanonical: unit.factorToCanonical,
      decimalPlaces: unit.decimalPlaces,
      isSystemDefined: true,
    })),
    skipDuplicates: true,
  });

  // Keep the standard SQFT display precision consistent for existing companies.
  await tx.unitOfMeasure.updateMany({
    where: {
      companyId,
      code: "SQFT",
      isSystemDefined: true,
    },
    data: {
      decimalPlaces: 2,
    },
  });
}
