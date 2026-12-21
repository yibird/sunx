import { describe, expect, it } from "bun:test";
import * as drizzlePkg from "../index.ts";

describe("@sunxjs/drizzle public API", () => {
  it("exports the expected surface", () => {
    const keys = Object.keys(drizzlePkg).sort();
    expect(keys).toEqual(
      [
        "AcquireTimeoutError",
        "DEFAULT_DRIZZLE_NAME",
        "DRIZZLE_EVENTS",
        "DrizzleClosedError",
        "DrizzleConfigurationError",
        "DrizzleDatabaseNotFoundError",
        "DrizzleError",
        "DrizzleModule",
        "DrizzleTransactionError",
        "DrizzleTransactionHost",
        "InjectDrizzle",
        "InjectTransactionHost",
        "NoTransactionError",
        "SqliteTurnCoordinator",
        "TransactionFinishedError",
        "Transactional",
        "bunSqlOf",
        "classifySqlError",
        "drizzleCheck",
        "drizzleInMemory",
        "getDrizzleToken",
        "getDrizzleTransactionHostToken",
        "getSqliteTurnCoordinator",
        "installSqliteSyncTransactionGuard",
        "transactionAware",
      ].sort(),
    );
  });
});
