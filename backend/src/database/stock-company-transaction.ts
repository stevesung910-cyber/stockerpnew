import type { Prisma } from "./generated";
import { prisma } from "./prisma";

export function stockCompanyTransaction<T>(companyId: string, work: (tx: Prisma.TransactionClient) => Promise<T>) {
  return prisma.$transaction(async tx => {
    // Read Committed obtains a fresh snapshot after the lock wait.
    await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${companyId}, 18723))`;
    await tx.$queryRaw`SELECT set_config('stockerp.company_id', ${companyId}, true)`;
    return work(tx);
  }, { isolationLevel: "ReadCommitted", maxWait: 10000, timeout: 30000 });
}
