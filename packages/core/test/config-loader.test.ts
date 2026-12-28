import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  ApplicationStateError,
  Config,
  ConfigError,
  createApp,
  createToken,
  defineModule,
  Injectable,
  loadConfig,
  loadEnvConfig,
  type StandardSchemaV1,
} from "../index.ts";

async function withConfigDir(
  files: Record<string, string>,
  run: (directory: string) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "sunx-config-"));
  try {
    for (const [name, content] of Object.entries(files))
      await writeFile(join(directory, name), content);
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("loads JSON, YAML and profile files with deep merge and array replacement", async () => {
  await withConfigDir(
    {
      "config.json": JSON.stringify({
        app: { name: "base", port: 3000, tags: ["a"], nested: { keep: true } },
        list: [1, 2],
        jsonOnly: true,
      }),
      "config.yaml": "app:\n  port: 4000\n  host: localhost\nlist: [3]\nyamlOnly: true\n",
      "config.prod.json": JSON.stringify({ app: { name: "prod", port: 5000 }, profile: "prod" }),
    },
    async (directory) => {
      const loaded = await loadConfig({ directory, environment: "prod" });
      expect(loaded.values).toEqual({
        app: { name: "prod", port: 5000, tags: ["a"], nested: { keep: true }, host: "localhost" },
        list: [3],
        jsonOnly: true,
        yamlOnly: true,
        profile: "prod",
      });
      expect(loaded.sources.map((source) => basename(source))).toEqual([
        "config.json",
        "config.yaml",
        "config.prod.json",
      ]);
      expect(loaded.environment).toEqual(["prod"]);
      expect(loaded.config).toBeInstanceOf(Config);
      expect(loaded.config.get("app.host")).toBe("localhost");
      expect(loaded.config.getOrThrow("app.port")).toBe(5000);
    },
  );
});

test("JS/TS modules can export objects or async functions and profiles apply in order", async () => {
  await withConfigDir(
    {
      "config.mjs": "export default { profile: 'base', app: { fromJs: true } };\n",
      "config.stage.mjs": "export default { profile: 'stage', stageOnly: true };\n",
      "config.prod.ts":
        "export default async ({ environment }) => ({ profile: 'prod', seen: environment });\n",
    },
    async (directory) => {
      const loaded = await loadConfig({ directory, environment: ["stage", "prod"] });
      expect(loaded.values).toEqual({
        profile: "prod",
        app: { fromJs: true },
        stageOnly: true,
        seen: ["stage", "prod"],
      });
      expect(loaded.sources.map((source) => basename(source))).toEqual([
        "config.mjs",
        "config.stage.mjs",
        "config.prod.ts",
      ]);
    },
  );
});

test("named exports, custom extension order and config export are supported", async () => {
  await withConfigDir(
    {
      "config.ts": "export const app = { name: 'named' };\nexport const port = 123;\n",
    },
    async (directory) => {
      const named = await loadConfig({ directory, extensions: [".ts"] });
      expect(named.values).toEqual({ app: { name: "named" }, port: 123 });
    },
  );

  await withConfigDir(
    {
      "config.json": JSON.stringify({ value: "json" }),
      "config.yaml": "value: yaml\n",
    },
    async (directory) => {
      const reordered = await loadConfig({ directory, extensions: [".yaml", ".json"] });
      expect(reordered.values.value).toBe("json");
      expect(reordered.sources.map((source) => basename(source))).toEqual([
        "config.yaml",
        "config.json",
      ]);
    },
  );

  await withConfigDir(
    {
      "config.mjs": "export const config = { value: 'from-config-export' };\n",
    },
    async (directory) => {
      const loaded = await loadConfig({ directory, extensions: [".mjs"] });
      expect(loaded.values).toEqual({ value: "from-config-export" });
    },
  );
});

test("configuration errors include clear causes", async () => {
  await withConfigDir({ "config.json": "{bad json" }, async (directory) => {
    await expect(loadConfig({ directory })).rejects.toBeInstanceOf(ConfigError);
  });

  await withConfigDir({ "config.yaml": "just-a-scalar\n" }, async (directory) => {
    await expect(loadConfig({ directory })).rejects.toMatchObject({
      name: "ConfigError",
      message: expect.stringContaining("plain object"),
    });
  });

  await withConfigDir({ "config.yaml": "app: [unclosed\n" }, async (directory) => {
    await expect(loadConfig({ directory })).rejects.toMatchObject({
      name: "ConfigError",
      cause: expect.any(Error),
    });
  });

  await withConfigDir({ "config.mjs": "export default [1, 2];\n" }, async (directory) => {
    await expect(loadConfig({ directory })).rejects.toBeInstanceOf(ConfigError);
  });

  await withConfigDir(
    { "config.mjs": "export default () => { throw new Error('boom'); };\n" },
    async (directory) => {
      await expect(loadConfig({ directory })).rejects.toMatchObject({
        name: "ConfigError",
        cause: expect.any(Error),
      });
    },
  );

  await withConfigDir({ "config.mjs": "export default {\n" }, async (directory) => {
    await expect(loadConfig({ directory })).rejects.toMatchObject({
      name: "ConfigError",
      message: expect.stringContaining("Failed to load"),
    });
  });

  await withConfigDir({ "config.json": '{"__proto__": {"polluted": true}}' }, async (directory) => {
    await expect(loadConfig({ directory })).rejects.toMatchObject({
      name: "ConfigError",
      message: expect.stringContaining("Forbidden"),
    });
  });
});

test("directory, environment, extension and empty-file validation fails fast", async () => {
  await withConfigDir({}, async (directory) => {
    await expect(loadConfig({ directory })).rejects.toMatchObject({
      name: "ConfigError",
      message: expect.stringContaining("No configuration files"),
    });
  });

  await withConfigDir({}, async (directory) => {
    await expect(loadConfig({ directory: join(directory, "missing") })).rejects.toMatchObject({
      name: "ConfigError",
      message: expect.stringContaining("does not exist"),
    });
    const file = join(directory, "not-a-directory");
    await writeFile(file, "x");
    await expect(loadConfig({ directory: file })).rejects.toMatchObject({
      name: "ConfigError",
      message: expect.stringContaining("not a directory"),
    });
  });

  await withConfigDir({ "config.json": "{}" }, async (directory) => {
    await expect(loadConfig({ directory, environment: "../prod" })).rejects.toMatchObject({
      name: "ConfigError",
      message: expect.stringContaining("Invalid configuration environment"),
    });
    await expect(loadConfig({ directory, extensions: [] })).rejects.toMatchObject({
      name: "ConfigError",
      message: expect.stringContaining("At least one"),
    });
    await expect(loadConfig({ directory, extensions: [".toml" as never] })).rejects.toMatchObject({
      name: "ConfigError",
      message: expect.stringContaining("Unsupported"),
    });
  });
});

test("loadConfig defaults to the current working directory", async () => {
  await withConfigDir({ "config.json": JSON.stringify({ root: true }) }, async (directory) => {
    const entry = pathToFileURL(join(import.meta.dir, "..", "index.ts")).href;
    const script = `import { loadConfig } from ${JSON.stringify(entry)}; const { values } = await loadConfig(); console.log(JSON.stringify(values));`;
    const result = Bun.spawnSync({
      cmd: [process.execPath, "-e", script],
      cwd: directory,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain('"root":true');
  });
});

test("applications load file configuration before compiling and expose Config and custom subclasses", async () => {
  interface MyValues {
    readonly app: { readonly name: string };
    readonly enabled: boolean;
  }
  class AppConfig extends Config<MyValues> {}

  await withConfigDir(
    {
      "config.json": JSON.stringify({ app: { name: "base" } }),
      "config.test.json": JSON.stringify({ app: { name: "test-app" }, enabled: true }),
    },
    async (directory) => {
      @Injectable(AppConfig)
      class FeatureService {
        constructor(readonly cfg: AppConfig) {}
      }
      const CLIENT = createToken<AppConfig>("config-client");
      const module = defineModule({
        providers: [
          FeatureService,
          { provide: CLIENT, inject: [AppConfig], useFactory: (config: AppConfig) => config },
        ],
      });
      const app = createApp(module, {
        config: {
          directory,
          environment: "test",
          schema: (raw) => raw as MyValues,
          as: AppConfig,
        },
      });
      expect(() => app.config).toThrow(ApplicationStateError);
      await app.init();
      expect(app.config).toBeInstanceOf(AppConfig);
      expect<unknown>(app.get(Config)).toBe(app.config);
      expect(app.get(AppConfig)).toBe(app.config);
      expect(app.config.values.app.name).toBe("test-app");
      expect(app.get(AppConfig).get("app.name")).toBe("test-app");
      expect(app.get(FeatureService).cfg).toBe(app.config);
      expect(app.get(CLIENT)).toBe(app.config);
      await app.close();
    },
  );
});

test("applications accept a prebuilt Config (or subclass) instance or an empty default configuration", async () => {
  class AppConfig extends Config<{ readonly value: number }> {}

  const instance = new AppConfig({ value: 1 });
  const configured = createApp({}, { config: instance });
  expect(configured.config).toBe(instance);
  await configured.init();
  expect(configured.config).toBe(instance);
  expect(configured.get(Config)).toBe(instance);
  expect(configured.get(AppConfig)).toBe(instance);
  expect(configured.get(AppConfig).values.value).toBe(1);
  await configured.close();

  const empty = createApp({});
  expect(() => empty.config).toThrow(ApplicationStateError);
  await empty.init();
  expect(empty.config).toBeInstanceOf(Config);
  expect(empty.get(Config)).toBe(empty.config);
  expect(empty.config.get("anything")).toBeUndefined();
  await empty.close();
});

test("loadConfig validates the as option and returns an instance of the subclass", async () => {
  class TypedConfig extends Config<{ readonly port: number }> {}
  await withConfigDir({ "config.json": JSON.stringify({ port: 8080 }) }, async (directory) => {
    const loaded = await loadConfig({
      directory,
      schema: (raw) => ({ port: Number((raw as { port: unknown }).port) }),
      as: TypedConfig,
    });
    expect(loaded.config).toBeInstanceOf(TypedConfig);
    expect(loaded.config.values.port).toBe(8080);
    expect(loaded.config.get("port")).toBe(8080);

    class NotConfig {}
    await expect(loadConfig({ directory, as: NotConfig as never })).rejects.toMatchObject({
      name: "ConfigError",
      message: expect.stringContaining('"as" option'),
    });
  });
});

test("configuration load failures fail application initialization", async () => {
  await withConfigDir({}, async (directory) => {
    const app = createApp({}, { config: { directory: join(directory, "missing") } });
    await expect(app.init()).rejects.toBeInstanceOf(ConfigError);
    expect(app.state).toBe("failed");
    await app.close();
  });
});

test("loadEnvConfig parses prefixes, separators, coercion, custom parseKey and rejects forbidden keys", () => {
  expect(
    loadEnvConfig({
      prefix: "APP_",
      coerce: true,
      source: {
        UNRELATED: "ignored",
        APP_: "empty-after-prefix",
        APP_UNDEF: undefined,
        APP_DATABASE__HOST: "db.local",
        APP_DATABASE__PORT: "5432",
        APP_DATABASE__SSL: "true",
        APP_DATABASE__DEBUG: "false",
        APP_RATE: "-0.25",
        APP_ZERO: "0",
        APP_EMPTY: "",
        APP_ZIP: "00123",
        APP_HEX: "0x10",
        APP_SNOWFLAKE: "99999999999999999999",
        APP_INF: "Infinity",
        APP_CONFLICT: "scalar",
        APP_CONFLICT__NESTED: "wins",
        APP_OBJ__CHILD: "before",
        APP_OBJ: "overwritten",
        APP___LEADING: "trimmed",
      },
    }),
  ).toEqual({
    database: { host: "db.local", port: 5432, ssl: true, debug: false },
    rate: -0.25,
    zero: 0,
    empty: "",
    zip: "00123",
    hex: "0x10",
    snowflake: "99999999999999999999",
    inf: "Infinity",
    conflict: { nested: "wins" },
    obj: "overwritten",
    leading: "trimmed",
  });

  expect(
    loadEnvConfig({
      separator: "",
      lowercase: false,
      source: { Keep__Case: "123" },
    }),
  ).toEqual({ Keep__Case: "123" });

  expect(
    loadEnvConfig({
      prefix: "SVC_",
      parseKey: (key) => {
        if (key === "SKIP") return undefined;
        if (key === "EMPTY") return [];
        if (key === "BLANKS") return ["", ""];
        return key.toLowerCase().split("_");
      },
      source: { SVC_SKIP: "1", SVC_EMPTY: "2", SVC_BLANKS: "3", SVC_HTTP_PORT: "8080" },
    }),
  ).toEqual({ http: { port: "8080" } });

  expect(() => loadEnvConfig({ source: { CONSTRUCTOR__POLLUTED: "1" } })).toThrow(ConfigError);
  expect(() => loadEnvConfig({ source: { PROTOTYPE__POLLUTED: "1" } })).toThrow(ConfigError);
  expect(() =>
    loadEnvConfig({
      parseKey: () => ["__proto__", "polluted"],
      source: { EVIL: "1" },
    }),
  ).toThrow(ConfigError);

  const envKey = "SUNX_TEST_ENV_DEFAULT_SRC";
  process.env[envKey] = "from-process-env";
  try {
    const parsed = loadEnvConfig({ prefix: "SUNX_TEST_ENV_" });
    expect(parsed).toEqual({ default_src: "from-process-env" });
  } finally {
    delete process.env[envKey];
  }
});

test("loadConfig supports optional directories/files and merges env overrides on top of files", async () => {
  await withConfigDir({}, async (directory) => {
    const missing = await loadConfig({
      directory: join(directory, "does-not-exist"),
      optional: true,
    });
    expect(missing.values).toEqual({});
    expect(missing.sources).toEqual([]);

    const empty = await loadConfig({ directory, optional: true });
    expect(empty.values).toEqual({});
    expect(empty.sources).toEqual([]);

    // 路径实际指向文件而非目录时，即使 optional: true 也必须报错。
    const filePath = join(directory, "file.txt");
    await writeFile(filePath, "x");
    await expect(loadConfig({ directory: filePath, optional: true })).rejects.toMatchObject({
      name: "ConfigError",
      message: expect.stringContaining("not a directory"),
    });

    // env: false 不放宽零文件校验。
    await expect(loadConfig({ directory, env: false })).rejects.toMatchObject({
      name: "ConfigError",
      message: expect.stringContaining("No configuration files"),
    });

    // 启用 env 允许空目录无配置文件。
    const envOnly = await loadConfig({
      directory,
      env: { prefix: "APP_", coerce: true, source: { APP_PORT: "9000", APP_DB__HOST: "10.0.0.1" } },
    });
    expect(envOnly.values).toEqual({ port: 9000, db: { host: "10.0.0.1" } });
    expect(envOnly.sources).toEqual([]);
    expect(envOnly.config.get("port")).toBe(9000);
  });

  // env 覆盖文件与 profile 文件（12-factor 优先级）。
  await withConfigDir(
    {
      "config.json": JSON.stringify({ db: { host: "file-host", port: 5432 }, keep: true }),
      "config.prod.json": JSON.stringify({ db: { host: "prod-host" } }),
    },
    async (directory) => {
      const loaded = await loadConfig({
        directory,
        environment: "prod",
        env: {
          prefix: "APP_",
          coerce: true,
          source: { APP_DB__HOST: "env-host", APP_DB__SSL: "true" },
        },
      });
      expect(loaded.values).toEqual({
        db: { host: "env-host", port: 5432, ssl: true },
        keep: true,
      });
      expect(loaded.sources.map((s) => basename(s))).toEqual(["config.json", "config.prod.json"]);
    },
  );

  // env: true 直接读取 process.env 且允许零文件。
  await withConfigDir({}, async (directory) => {
    const envKey = "SUNX_TEST_ENV_TRUE__VALUE";
    process.env[envKey] = "ok";
    try {
      const loaded = await loadConfig({ directory, env: true });
      expect(loaded.config.get("sunx_test_env_true.value")).toBe("ok");
    } finally {
      delete process.env[envKey];
    }
  });
});

test("loadConfig validates merged configuration via validator functions and Standard Schema v1", async () => {
  await withConfigDir(
    {
      "config.json": JSON.stringify({ port: 3000 }),
    },
    async (directory) => {
      // 同步函数返回转换后的普通对象。
      const syncTransformed = await loadConfig<Record<string, unknown>>({
        directory,
        schema: (raw) => ({ ...(raw as Record<string, unknown>), host: "0.0.0.0" }),
      });
      expect(syncTransformed.values).toEqual({ port: 3000, host: "0.0.0.0" });

      // 异步断言函数返回 void 保留原配置。
      const asyncAsserted = await loadConfig({
        directory,
        schema: async (raw) => {
          await Promise.resolve();
          if (typeof (raw as { port?: unknown }).port !== "number")
            throw new Error("port must be a number");
        },
      });
      expect(asyncAsserted.values).toEqual({ port: 3000 });

      // 函数抛错（Error / 非 Error / ConfigError）与返回禁用键。
      await expect(
        loadConfig({
          directory,
          schema: () => {
            throw new Error("missing secret");
          },
        }),
      ).rejects.toMatchObject({
        name: "ConfigError",
        message: expect.stringContaining("missing secret"),
      });

      await expect(
        loadConfig({
          directory,
          schema: () => {
            throw "string-failure";
          },
        }),
      ).rejects.toMatchObject({
        name: "ConfigError",
        message: expect.stringContaining("string-failure"),
      });

      await expect(
        loadConfig({
          directory,
          schema: () => {
            throw new ConfigError("direct config error");
          },
        }),
      ).rejects.toMatchObject({ name: "ConfigError", message: "direct config error" });

      await expect(
        loadConfig({
          directory,
          schema: () => ({ constructor: { bad: true } }),
        }),
      ).rejects.toMatchObject({
        name: "ConfigError",
        message: expect.stringContaining("Forbidden"),
      });

      // Standard Schema v1 同步成功 + 默认值转换。
      const standardPass: StandardSchemaV1<unknown, { port: number; validated: boolean }> = {
        "~standard": {
          version: 1,
          vendor: "test",
          validate(value) {
            const obj = value as { port?: number };
            return { value: { port: obj.port ?? 8080, validated: true } };
          },
        },
      };
      const stdLoaded = await loadConfig({ directory, schema: standardPass });
      expect(stdLoaded.values).toEqual({ port: 3000, validated: true });

      // Standard Schema v1 异步返回非普通对象时保留原配置。
      const standardAsyncPrimitive: StandardSchemaV1<unknown, Record<string, unknown>> = {
        "~standard": {
          async validate() {
            await Promise.resolve();
            return { value: true as unknown as Record<string, unknown> };
          },
        },
      };
      expect((await loadConfig({ directory, schema: standardAsyncPrimitive })).values).toEqual({
        port: 3000,
      });

      // Standard Schema v1 返回 issues（含路径段对象与无路径 issue）。
      const standardIssues: StandardSchemaV1<unknown, Record<string, unknown>> = {
        "~standard": {
          version: 1,
          vendor: "test",
          validate: () => ({
            issues: [
              { path: ["database", { key: "port" }], message: "expected number" },
              { message: "root invalid" },
            ],
          }),
        },
      };
      await expect(loadConfig({ directory, schema: standardIssues })).rejects.toMatchObject({
        name: "ConfigError",
        message: "Configuration validation failed: database.port: expected number; root invalid",
      });

      // Standard Schema v1 空 issues 数组与 validate 抛错。
      await expect(
        loadConfig({
          directory,
          schema: { "~standard": { validate: () => ({ issues: [] }) } },
        }),
      ).rejects.toMatchObject({
        name: "ConfigError",
        message: "Configuration validation failed: invalid configuration",
      });

      await expect(
        loadConfig({
          directory,
          schema: {
            "~standard": {
              validate: () => {
                throw new Error("validator exploded");
              },
            },
          },
        }),
      ).rejects.toMatchObject({
        name: "ConfigError",
        message: expect.stringContaining("validator exploded"),
      });

      await expect(
        loadConfig({
          directory,
          schema: {
            "~standard": {
              validate: () => {
                throw "raw-error";
              },
            },
          },
        }),
      ).rejects.toMatchObject({
        name: "ConfigError",
        message: expect.stringContaining("raw-error"),
      });

      await expect(
        loadConfig({
          directory,
          schema: {
            "~standard": {
              validate: () => {
                throw new ConfigError("std config error");
              },
            },
          },
        }),
      ).rejects.toMatchObject({ name: "ConfigError", message: "std config error" });

      // 非法 schema 选项。
      await expect(loadConfig({ directory, schema: 123 as never })).rejects.toMatchObject({
        name: "ConfigError",
        message: expect.stringContaining("Standard Schema v1"),
      });
    },
  );

  // 在 createApp 中端到端使用 optional + env + schema。
  await withConfigDir({}, async (directory) => {
    const app = createApp(
      {},
      {
        config: {
          directory: join(directory, "absent"),
          optional: true,
          env: { prefix: "APP_", coerce: true, source: { APP_PORT: "4000" } },
          schema: {
            "~standard": {
              validate: (v) => ({ value: { ...(v as Record<string, unknown>), ready: true } }),
            },
          },
        },
      },
    );
    await app.init();
    expect(app.config.get("port")).toBe(4000);
    expect(app.config.get("ready")).toBe(true);
    await app.close();
  });
});

test("loadEnvConfig and loadConfig reject unknown options with actionable errors", async () => {
  expect(() => loadEnvConfig({ env: { APP_PORT: "3000" } } as never)).toThrow(
    /Unknown option "env" in loadEnvConfig\(\)\. Did you mean "source"\?/,
  );
  expect(() => loadEnvConfig({ schema: {} } as never)).toThrow(
    /Unknown option "schema" in loadEnvConfig\(\)\. Pass "schema" to loadConfig\(\) instead\./,
  );
  expect(() => loadEnvConfig({ bogus: true } as never)).toThrow(ConfigError);
  expect(() => loadEnvConfig(null as never)).toThrow(ConfigError);

  await expect(loadConfig({ bogus: true } as never)).rejects.toThrow(ConfigError);
  await expect(loadConfig({ env: "bad" as never })).rejects.toThrow(ConfigError);
});
