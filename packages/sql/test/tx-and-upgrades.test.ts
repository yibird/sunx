import { expect, test } from "bun:test";
import { createApp, createToken, defineModule, inject } from "@sunxjs/core";
import {
  ACQUIRE_TIMEOUT_BRAND,
  classifySqlError,
  DEFAULT_SQL_CLOSE_TIMEOUT,
  DEFAULT_SQLITE_ACQUIRE_TIMEOUT_MS,
  getSqliteTurnCoordinator,
  isAcquireTimeoutError,
  isTransactionFinishedError,
  Sql,
  SqlManager,
  SqlModule,
  TRANSACTION_FINISHED_BRAND,
  type SqlObservation,
  type SqlObserver,
} from "../index.ts";
import { createMemorySql } from "../src/testing/contracts.ts";

const TELEMETRY_ATTACH = Symbol.for("sunx:telemetry:attach");
const TELEMETRY_SOURCE = Symbol.for("sunx:telemetry:source");

test("DEFAULT_SQL_CLOSE_TIMEOUT is 5000 ms and close() converts ms to seconds for Bun.SQL", async () => {
  expect(DEFAULT_SQL_CLOSE_TIMEOUT).toBe(5_000);
  expect(DEFAULT_SQLITE_ACQUIRE_TIMEOUT_MS).toBe(30_000);
  const raw = createMemorySql();
  const seenTimeouts: Array<number | undefined> = [];
  const origClose = raw.close.bind(raw);
  Object.defineProperty(raw, "close", {
    value: async (opts?: { timeout?: number }) => {
      seenTimeouts.push(opts?.timeout);
      return origClose(opts);
    },
  });
  const manager = new SqlManager({ name: "ms-check", sql: raw, closeTimeout: 2_500 });
  expect(manager.closeTimeout).toBe(2_500);
  await manager.close();
  expect(seenTimeouts).toEqual([2.5]);
});

test("SqlModule supports global: true and dynamic telemetry attach with source dedup", async () => {
  const seen: SqlObservation[] = [];
  const sourceToken = { id: "obs-1" };
  const mkObserver = (): SqlObserver & { [TELEMETRY_SOURCE]?: unknown } => ({
    [TELEMETRY_SOURCE]: sourceToken,
    onOperation(obs) {
      seen.push(obs);
    },
  });

  const sqlMod = SqlModule.forRoot({
    adapter: "sqlite",
    filename: ":memory:",
    global: true,
  });

  class Reader {
    readonly sql = inject(Sql);
  }
  const FeatureMod = defineModule({ name: "FeatureMod", providers: [Reader], exports: [Reader] });
  const app = createApp(defineModule({ imports: [sqlMod, FeatureMod] }));
  await app.init();
  try {
    const manager = app.get(SqlModule.manager()) as SqlManager & {
      [TELEMETRY_ATTACH](observer: SqlObserver): void;
    };
    const obsA = mkObserver();
    const obsB = mkObserver();
    manager[TELEMETRY_ATTACH](obsA);
    manager[TELEMETRY_ATTACH](obsB);

    await app.get(Reader).sql`SELECT 1 AS n`;
    const queryObs = seen.filter((o) => o.operation === "query");
    expect(queryObs.length).toBe(1);
    expect(queryObs[0]?.outcome).toBe("ok");
  } finally {
    await app.close();
  }
});

test("classifySqlError, error brands, and SqliteTurnCoordinator work across drivers", async () => {
  expect(classifySqlError({ code: "23505" })).toBe("unique");
  expect(classifySqlError({ code: "23503", message: "Key (id) is not present in table" })).toBe(
    "missingReference",
  );
  expect(classifySqlError({ errno: 1213 })).toBe("conflict");
  expect(classifySqlError({ cause: { code: "SQLITE_CONSTRAINT_UNIQUE" } })).toBe("unique");
  expect(classifySqlError(new Error("NOT NULL constraint failed: users.email"))).toBe("notNull");
  expect(classifySqlError({ message: "other" })).toBeUndefined();

  const finishedErr = Object.assign(new Error("done"), { [TRANSACTION_FINISHED_BRAND]: true });
  const timeoutErr = Object.assign(new Error("timeout"), { [ACQUIRE_TIMEOUT_BRAND]: true });
  expect(isTransactionFinishedError(finishedErr)).toBe(true);
  expect(isTransactionFinishedError(new Error("done"))).toBe(false);
  expect(isAcquireTimeoutError(timeoutErr)).toBe(true);
  expect(isAcquireTimeoutError(new Error("timeout"))).toBe(false);

  const dbKey = {};
  const c1 = getSqliteTurnCoordinator(dbKey);
  const c2 = getSqliteTurnCoordinator(dbKey);
  expect(c1).toBe(c2);

  const order: string[] = [];
  let releaseFirst!: () => void;
  const firstStarted = new Promise<void>((r) => {
    const p1 = c1.runInTurn("test", 1_000, async () => {
      order.push("1-start");
      r();
      // Nested reentry inside same turn must not deadlock.
      await c1.runInTurn("test", 10, async () => {
        order.push("1-nested");
      });
      await new Promise<void>((done) => {
        releaseFirst = done;
      });
      order.push("1-end");
    });
    void p1;
  });
  await firstStarted;
  const p2 = c1.runInTurn("test", 1_000, async () => {
    order.push("2-run");
  });
  await expect(c1.runInTurn("test", 20, async () => "never")).rejects.toSatisfy(
    isAcquireTimeoutError,
  );
  releaseFirst();
  await p2;
  expect(order).toEqual(["1-start", "1-nested", "1-end", "2-run"]);

  const _tok = createToken<string>("unused-check");
  expect(_tok).toBeDefined();
});
