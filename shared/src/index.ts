export type ApiSuccess<T> = { data: T; meta?: { requestId: string } };
export type ApiFailure = { error: { code: string; message: string; details?: unknown }; meta?: { requestId: string } };
export type ApiResponse<T> = ApiSuccess<T> | ApiFailure;
export type CompanySummary = { id: string; name: string; legalName?: string; gstin?: string; active: boolean };
export type UserSummary = { id: string; displayName: string; email: string };
export type HealthResponse = { status: "ok"; service: "stockerp-api"; timestamp: string };
export type PageQuery = { page: number; pageSize: 10 | 25 | 50 | 100; search?: string; sortBy?: string; sortOrder?: "asc" | "desc" };

export const stockMovementKinds = {
  OPENING: ["INITIAL_OPENING"],
  RECEIPT: ["MATERIAL_INWARD", "PURCHASE_RECEIPT", "CUSTOMER_RETURN", "JOB_WORK_RETURN", "PRODUCTION_RECEIPT", "OTHER_INWARD"],
  ISSUE: ["MATERIAL_ISSUE", "INTERNAL_CONSUMPTION", "AUTHORIZED_ISSUE", "JOB_WORK_DISPATCH", "SALES_DELIVERY", "PURCHASE_RETURN", "OTHER_OUTWARD"],
  TRANSFER: ["IMMEDIATE_TRANSFER"],
  ADJUSTMENT: ["PHYSICAL_COUNT", "POSITIVE_ADJUSTMENT", "NEGATIVE_ADJUSTMENT", "DAMAGED", "REJECTED", "EXPIRED", "WRITE_OFF", "OTHER_ADJUSTMENT"],
} as const;

export * from "./gst";

export * from "./unit-conversion";
