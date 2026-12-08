import { expect, test } from "bun:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Config, createApp, defineModule, LOGGER } from "@sunx/core";
import { createTransformPlugin, transformSource } from "@sunx/transform";

test("a fresh Bun process loads the public preload and injects through module exports", () => {
  const root = join(import.meta.dir, "../../..");
  const run = Bun.spawnSync(
    [process.execPath, "--preload", "@sunx/transform/preload", "./packages/core/examples/main.ts"],
    { cwd: root },
  );
  expect(run.stderr.toString()).toBe("");
  expect(run.exitCode).toBe(0);
});

test("Core consumes the built JavaScript without a runtime plugin", async () => {
  const result = await Bun.build({
    entrypoints: [join(import.meta.dir, "../examples/build-fixture.ts")],
    target: "bun",
    plugins: [createTransformPlugin()],
  });
  expect(result.success).toBe(true);
  const output = await result.outputs[0]!.text();
  expect(output).toContain("sunx:deps");
  const built: typeof import("../examples/build-fixture.ts") = await import(
    `data:text/javascript;base64,${Buffer.from(output).toString("base64")}`
  );
  const app = createApp(defineModule({ providers: [built.UserRepository, built.BuildFixture] }));
  try {
    await app.init();
    expect((await app.resolve(built.BuildFixture)).repository).toBeInstanceOf(built.UserRepository);
  } finally {
    await app.close();
  }
});

test("Injected<typeof TOKEN> and namespace class references wire end-to-end with @sunx/core", async () => {
  const coreEntry = pathToFileURL(join(import.meta.dir, "../../core/index.ts")).href;
  const repoSource = transformSource(
    `export class UserRepository { readonly ok = true; }`,
    "repo.ts",
  );
  const repoJs = new Bun.Transpiler({ loader: "ts" }).transformSync(repoSource);
  const repoUrl = `data:text/javascript;base64,${Buffer.from(repoJs).toString("base64")}`;
  const source = `
    import { Config, createToken, LOGGER, type Injected } from ${JSON.stringify(coreEntry)};
    import * as Fixture from ${JSON.stringify(repoUrl)};
    export const GREETING = createToken<string>("greeting");
    export class AppConfig extends Config<{ readonly app: { readonly name: string } }> {}
    export class GreeterService {
      constructor(
        readonly repo: Fixture.UserRepository,
        readonly logger: Injected<typeof LOGGER>,
        readonly config: Config,
        readonly appConfig: AppConfig,
        readonly greeting: Injected<typeof GREETING>,
      ) {}
    }
  `;
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(
    transformSource(source, "greeter.ts"),
  );
  const mod = await import(`data:text/javascript;base64,${Buffer.from(js).toString("base64")}`);
  const fixture = await import(repoUrl);
  const config = new mod.AppConfig({ app: { name: "sunx-demo" } });
  const app = createApp(
    defineModule({
      providers: [
        fixture.UserRepository,
        { provide: mod.GREETING, useValue: "hello" },
        mod.GreeterService,
      ],
    }),
    { config },
  );
  try {
    await app.init();
    const svc = app.get<any>(mod.GreeterService);
    expect(svc.repo).toBeInstanceOf(fixture.UserRepository);
    expect(svc.logger).toBe(app.logger);
    expect(svc.config).toBe(app.config);
    expect(svc.appConfig).toBe(app.config);
    expect(svc.appConfig.values.app.name).toBe("sunx-demo");
    expect(svc.appConfig.get("app.name")).toBe("sunx-demo");
    expect(svc.greeting).toBe("hello");
    expect(app.get(LOGGER)).toBe(svc.logger);
    expect(app.get(Config)).toBe(svc.config);
    expect(app.get(mod.AppConfig)).toBe(svc.appConfig);
  } finally {
    await app.close();
  }
});
