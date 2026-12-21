import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DataSource } from "typeorm";
import {
  BunSqliteDriver,
  Column,
  Entity,
  PrimaryGeneratedColumn,
  TypeOrmConfigurationError,
} from "../index.ts";

describe("BunSqliteDriver", () => {
  test("supports prepare, pragma, busy_timeout, Buffer blobs, NULL binding, and prepareDatabase", async () => {
    const raw = new BunSqliteDriver(":memory:", { timeout: 2500 });
    try {
      expect(raw.native).toBeInstanceOf(Database);
      expect(raw.pragma("busy_timeout")).toEqual([{ timeout: 2500 }]);

      // Rejects multi-statement prepare strings, allows semicolons inside quotes/comments
      expect(() => raw.prepare("SELECT 1; SELECT 2")).toThrow(RangeError);
      expect(raw.prepare("SELECT 'a;b' AS s -- trailing; comment").all()).toEqual([{ s: "a;b" }]);

      raw.prepare("CREATE TABLE t (id INTEGER PRIMARY KEY, payload BLOB, note TEXT)").run();
      const bytes = new Uint8Array([1, 2, 3, 4]);
      // undefined & plain object bind to NULL cleanly
      raw.prepare("INSERT INTO t (payload, note) VALUES (?, ?)").run(bytes, { ignored: true });
      raw.prepare("INSERT INTO t (payload, note) VALUES (?, ?)").run(undefined, undefined);

      const rows = raw.prepare("SELECT id, payload, note FROM t ORDER BY id").all() as Array<{
        id: number;
        payload: unknown;
        note: unknown;
      }>;
      expect(Buffer.isBuffer(rows[0]!.payload)).toBe(true);
      expect([...(rows[0]!.payload as Buffer)]).toEqual([1, 2, 3, 4]);
      expect(rows[0]!.note).toBeNull();
      expect(rows[1]!.payload).toBeNull();
      expect(rows[1]!.note).toBeNull();

      // Rejects SQLCipher key pragma rather than writing plaintext silently
      expect(() => raw.pragma('key = "secret"')).toThrow(TypeOrmConfigurationError);
    } finally {
      raw.close();
    }
  });

  test("works with TypeORM DataSource, WAL, prepareDatabase, readonly, and fileMustExist", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sunx-typeorm-driver-"));
    const dbPath = join(dir, "app.sqlite");

    @Entity("drv_blobs")
    class BlobItem {
      @PrimaryGeneratedColumn() id!: number;
      @Column("blob") data!: Buffer;
    }

    let preparedDb: BunSqliteDriver | undefined;
    const ds = new DataSource({
      type: "better-sqlite3",
      database: dbPath,
      driver: BunSqliteDriver,
      entities: [BlobItem],
      synchronize: true,
      enableWAL: true,
      prepareDatabase: (db) => {
        preparedDb = db;
      },
    });
    await ds.initialize();
    try {
      expect(preparedDb).toBeInstanceOf(BunSqliteDriver);
      expect(preparedDb!.native).toBeInstanceOf(Database);
      const repo = ds.getRepository(BlobItem);
      const saved = await repo.save(repo.create({ data: Buffer.from("hello-bun") }));
      const loaded = await repo.findOneByOrFail({ id: saved.id });
      expect(Buffer.isBuffer(loaded.data)).toBe(true);
      expect(loaded.data.toString("utf8")).toBe("hello-bun");
    } finally {
      await ds.destroy();
    }

    // fileMustExist rejects missing file
    expect(
      () => new BunSqliteDriver(join(dir, "missing.sqlite"), { fileMustExist: true }),
    ).toThrow();

    // readonly rejects writes
    const ro = new DataSource({
      type: "better-sqlite3",
      database: dbPath,
      driver: BunSqliteDriver,
      entities: [BlobItem],
      readonly: true,
    });
    await ro.initialize();
    try {
      expect(await ro.getRepository(BlobItem).count()).toBe(1);
      await expect(ro.getRepository(BlobItem).save({ data: Buffer.from("x") })).rejects.toThrow();
    } finally {
      await ro.destroy();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
