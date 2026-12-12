import "dotenv/config";

import { prisma } from "../../backend/src/database/prisma";
import { STANDARD_UNITS } from "../../backend/src/modules/companies/unit-catalogue";
import { seedCompanyUnits } from "../../backend/src/modules/companies/unit-seed";

const apply = process.argv.includes("--apply");

async function main() {
  const companies = await prisma.company.findMany({
    orderBy: { name: "asc" },
    select: { id: true, name: true },
  });

  if (companies.length === 0) {
    throw new Error("No companies found. Nothing to backfill.");
  }

  console.log(`Mode: ${apply ? "APPLY" : "DRY RUN"}`);
  console.log(`Standard catalogue: ${STANDARD_UNITS.length} units`);
  console.log(`Companies found: ${companies.length}`);

  const plans = await Promise.all(
    companies.map(async (company) => {
      const existing = await prisma.unitOfMeasure.findMany({
        where: { companyId: company.id },
        select: { code: true },
      });

      const existingCodes = new Set(existing.map((unit) => unit.code));
      const missingCodes = STANDARD_UNITS
        .filter((unit) => !existingCodes.has(unit.code))
        .map((unit) => unit.code);

      return {
        company,
        existingCount: existing.length,
        missingCodes,
      };
    }),
  );

  for (const plan of plans) {
    console.log("\n----------------------------------------");
    console.log(`Company: ${plan.company.name}`);
    console.log(`Company ID: ${plan.company.id}`);
    console.log(`Existing units: ${plan.existingCount}`);
    console.log(`Missing standard units: ${plan.missingCodes.length}`);
    console.log(`Units to insert: ${plan.missingCodes.join(", ") || "None"}`);
  }

  if (!apply) {
    console.log("\nDRY RUN COMPLETE. No database records were changed.");
    console.log("Review the output before running with --apply.");
    return;
  }

  await prisma.$transaction(
    async (tx) => {
      for (const plan of plans) {
        await seedCompanyUnits(tx, plan.company.id);
      }
    },
    { maxWait: 10_000, timeout: 30_000 },
  );

  console.log("\n===== POST-BACKFILL VERIFICATION =====");

  for (const plan of plans) {
    const [total, systemDefined] = await Promise.all([
      prisma.unitOfMeasure.count({
        where: { companyId: plan.company.id },
      }),
      prisma.unitOfMeasure.count({
        where: {
          companyId: plan.company.id,
          isSystemDefined: true,
        },
      }),
    ]);

    console.log(
      `${plan.company.name}: total=${total}, systemDefined=${systemDefined}`,
    );
  }

  console.log("\nBACKFILL TRANSACTION COMPLETED.");
}

main()
  .catch((error) => {
    console.error("BACKFILL FAILED:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
