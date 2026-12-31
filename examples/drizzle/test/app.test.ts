import { expect, test } from "bun:test";
import { createDrizzleApp } from "../src/index.ts";

test("drizzle commits valid transfers and rolls back failing @Transactional() calls", async () => {
  const { app, LedgerService } = createDrizzleApp();
  await app.init();
  try {
    const ledger = app.get(LedgerService);
    await ledger.seed();

    await ledger.transfer("alice", "bob", 25);
    expect(await ledger.balanceOf("alice")).toBe(75);
    expect(await ledger.balanceOf("bob")).toBe(75);

    await expect(ledger.transfer("alice", "bob", 50, true)).rejects.toThrow(
      "insufficient-funds-rollback",
    );
    expect(await ledger.balanceOf("alice")).toBe(75);
    expect(await ledger.balanceOf("bob")).toBe(75);
  } finally {
    await app.close();
  }
});
