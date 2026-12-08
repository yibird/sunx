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
    readonly ttlMs: number;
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
  expect(config.get("cache.ttlMs")).toBeUndefined();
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
