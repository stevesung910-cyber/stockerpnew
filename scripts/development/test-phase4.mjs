import { runPostgresTests } from "./run-postgres-tests.mjs";

process.exitCode = runPostgresTests(["backend/src/modules/trade/trade.integration.test.ts"]);
