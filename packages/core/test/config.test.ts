import { expect, test } from "bun:test";
import { Config, ConfigError } from "../index.ts";

interface AppValues {
  readonly port: number;
  readonly enabled: boolean;
  readonly empty: null;
  readonly database: {
    readonly host: string;
    readonly port: number;
    readonly pool?: {
      readonly max: number;
    };
  };
  readonly cache?: {
    readonly ttl: number;
  };
  readonly "literal.key"?: string;
}

test("reads typed values and 1/2/3-segment paths without mutating the source", () => {
  const source: AppValues = {
    port: 3000,
    enabled: false,
    empty: null,
    database: { host: "localhost", port: 5432, pool: { max: 20 } },
    "literal.key": "direct",
  };
  const config = new Config(source);

  expect(config.values).toBe(source);
  expect(config.values.database.pool?.max).toBe(20);
  expect(config.get("port")).toBe(3000);
  expect(config.get("enabled")).toBe(false);
  expect(config.get("empty")).toBeNull();
  expect(config.get("database.host")).toBe("localhost");
  expect(config.get("database.port")).toBe(5432);
  expect(config.get("database.pool.max")).toBe(20);
  expect(config.get("cache.ttl")).toBeUndefined();
  expect(config.get("literal.key")).toBe("direct");
  expect(source.database.host).toBe("localhost");
});

test("untyped Config reads arbitrary paths and safely returns undefined for missing segments", () => {
  const config = new Config<Record<string, unknown>>({
    database: { host: "localhost" },
    scalar: 1,
  });
  expect(config.get("database.host")).toBe("localhost");
  expect(config.get("database.missing")).toBeUndefined();
  expect(config.get("missing.deep.path")).toBeUndefined();
  expect(config.get("scalar.nested")).toBeUndefined();
});

test("getOrThrow rejects undefined and null but preserves falsy values", () => {
  const config = new Config<{
    zero: number;
    off: boolean;
    text: string;
    nullable: string | null;
    optional?: string;
    nested?: { host?: string };
  }>({
    zero: 0,
    off: false,
    text: "",
    nullable: null,
  });

  expect(config.getOrThrow("zero")).toBe(0);
  expect(config.getOrThrow("off")).toBe(false);
  expect(config.getOrThrow("text")).toBe("");
  expect(() => config.getOrThrow("nullable")).toThrow(ConfigError);
  expect(() => config.getOrThrow("optional")).toThrow('Missing configuration key "optional".');
  expect(() => config.getOrThrow("nested.host")).toThrow(
    'Missing configuration key "nested.host".',
  );
});

test("prototype keys are not treated as configuration and non-object values are rejected", () => {
  const config = new Config<Record<string, unknown>>({});
  expect(config.get("constructor")).toBeUndefined();
  expect(config.get("__proto__")).toBeUndefined();
  expect(config.get("toString")).toBeUndefined();
  expect(config.get("nested.toString")).toBeUndefined();

  expect(() => new Config(null as never)).toThrow(ConfigError);
  expect(() => new Config([] as never)).toThrow(ConfigError);
  expect(() => new Config("bad" as never)).toThrow(ConfigError);
});

test("M07: rejects circular plain objects/arrays with ConfigError while preserving shared non-circular DAG objects", async () => {
  // 1. Shared non-circular (DAG) objects and arrays are preserved cleanly
  const shared = { host: "db.internal", port: 5432 };
  const sharedArr = ["a", "b"];
  const dag = { primary: shared, replica: shared, listA: sharedArr, listB: sharedArr };
  const dagCfg = new Config(dag);
  expect(dagCfg.values).toBe(dag);
  expect(dagCfg.values.primary).toBe(dagCfg.values.replica);
  expect(dagCfg.values.listA).toBe(dagCfg.values.listB);
  expect(dagCfg.get("primary.host")).toBe("db.internal");
  expect(dagCfg.get("replica.port")).toBe(5432);

  // 2. Direct circular object and circular array throw ConfigError (never RangeError)
  const circularObj: Record<string, unknown> = { name: "loop" };
  circularObj.self = circularObj;
  expect(() => new Config(circularObj)).toThrow(ConfigError);

  const circularArr: unknown[] = [];
  circularArr.push(circularArr);
  expect(() => new Config({ items: circularArr })).toThrow(ConfigError);

  // 3. loadConfig() rejects circular JS config exports with ConfigError and clones shared DAG objects cleanly
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { loadConfig } = await import("../index.ts");

  const dir = mkdtempSync(join(tmpdir(), "sunx-config-m07-"));
  try {
    writeFileSync(
      join(dir, "config.mjs"),
      "export const shared = { host: 'db' }; export const sharedList = ['x']; export default { a: shared, b: shared, listA: sharedList, listB: sharedList };",
    );
    const loadedDag = await loadConfig<{
      a: { host: string };
      b: { host: string };
      listA: string[];
      listB: string[];
    }>({ directory: dir });
    expect(loadedDag.config.get("a.host")).toBe("db");
    expect(loadedDag.config.get("b.host")).toBe("db");
    // loadConfig allows shared non-circular DAG input but clones each branch separately
    expect(loadedDag.values.a).not.toBe(loadedDag.values.b);
    expect(loadedDag.values.listA).not.toBe(loadedDag.values.listB);

    writeFileSync(
      join(dir, "config.override.mjs"),
      "export default { a: { host: 'override-db' } };",
    );
    const overridden = await loadConfig<{ a: { host: string }; b: { host: string } }>({
      directory: dir,
      environment: "override",
    });
    expect(overridden.config.get("a.host")).toBe("override-db");
    expect(overridden.config.get("b.host")).toBe("db");

    writeFileSync(
      join(dir, "config.circ.mjs"),
      "const loop = { x: 1 }; loop.self = loop; export default loop;",
    );
    await expect(loadConfig({ directory: dir, environment: "circ" })).rejects.toBeInstanceOf(
      ConfigError,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
