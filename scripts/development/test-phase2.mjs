import { runPostgresTests } from "./run-postgres-tests.mjs";

process.exitCode = runPostgresTests([
  "backend/src/modules/inventory/inventory.integration.test.ts",
  "backend/src/modules/inventory/posting.integration.test.ts",
  "backend/src/modules/inventory/gst-party.integration.test.ts",
]);
