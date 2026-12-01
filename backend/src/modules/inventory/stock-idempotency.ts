import { createHash } from "node:crypto";
import type { Prisma } from "../../database/generated";

type StockOperation = "create" | "dispatch" | "receive" | "edit" | "post" | "reverse" | "source:purchase-receipt:v1" | "source:sales-delivery:v1";

export function stockRequestHash(payload: unknown) {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

// Call within the same company-locked transaction as the document write.
export async function replayStockDocument(
  tx: Prisma.TransactionClient, companyId: string, operation: StockOperation, key: string, requestHash: string
) {
  const record = await tx.stockIdempotencyRecord.findUnique({ where: { companyId_operation_key: { companyId, operation, key } } });
  if (!record) return null;
  if (record.requestHash !== requestHash) {
    throw Object.assign(new Error("Idempotency key was already used with a different request."), {
      status: 409, code: "IDEMPOTENCY_CONFLICT"
    });
  }
  if (record.resultSnapshot && typeof record.resultSnapshot === "object" && !Array.isArray(record.resultSnapshot)) {
    return record.resultSnapshot;
  }
  return tx.stockDocument.findFirstOrThrow({ where: { id: record.resultDocumentId, companyId }, include: { lines: true } });
}

export async function rememberStockDocument(
  tx: Prisma.TransactionClient, companyId: string, operation: StockOperation, key: string, requestHash: string, resultDocumentId: string
) {
  const document = await tx.stockDocument.findFirstOrThrow({
    where: { id: resultDocumentId, companyId },
    include: { lines: { orderBy: { lineNumber: "asc" } } }
  });
  const resultSnapshot = JSON.parse(JSON.stringify(document)) as Prisma.InputJsonObject;
  await tx.stockIdempotencyRecord.create({ data: { companyId, operation, key, requestHash, resultDocumentId, resultSnapshot } });
  return document;
}
