import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createApp,
  createLogger,
  createToken,
  defineModule,
  Injectable,
  type Application,
} from "@sunxjs/core";
import {
  Controller,
  defineController,
  Get,
  Post,
  type HttpContext,
  type StandardSchemaV1,
} from "@sunxjs/http";
import {
  ApiDoc,
  generateDocument,
  isOpenApiDocsRoute,
  OpenApiExplorer,
  OpenApiModule,
  type DocsRenderer,
  type OpenApiDocument,
  type PageOptions,
} from "../index.ts";
import { run } from "../src/cli.ts";
import { buildDocsController } from "../src/controller.ts";
import { readControllerRoutes } from "../src/generate/routes.ts";
import {
  resolveDocumentInfo,
  resolveOpenApiAsyncOptions,
  resolveOpenApiOptions,
} from "../src/options/resolve.ts";

const apps: Application[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) {
    try {
      await app.stop();
    } catch {
      /* already stopped */
    }
    try {
      await app.close();
    } catch {
      /* already closed */
    }
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

class StubRenderer implements DocsRenderer {
  calls = 0;
  failOnce = false;

  async page(_document: OpenApiDocument, options: PageOptions): Promise<string> {
    this.calls += 1;
    if (this.failOnce) {
      this.failOnce = false;
      throw new Error("transient failure");
    }
    return `<!doctype html><html><body>${options.mountedAt}|${options.jsonHref}|${options.warnings.length}</body></html>`;
  }

  async asset(name: string): Promise<Response> {
    if (name === "boom.js") throw new Error("disk read failed");
    if (name === "app.js") {
      return new Response("console.log(1);", { headers: { "content-type": "text/javascript" } });
    }
    return new Response("Not found", { status: 404 });
  }
}

@Injectable()
@Controller("/items")
class ItemsController {
  @Get("/:id")
  find() {
    return null;
  }
}

const itemsModule = defineModule({ name: "Items", providers: [ItemsController] });

describe("options validation and normalization", () => {
  test("normalizes consecutive slashes in mount paths and rejects invalid mounts", () => {
    const resolved = resolveOpenApiOptions({
      title: "API",
      version: "1",
      path: "//api///docs//",
      jsonPath: "//api//openapi.json/",
      controllers: [ItemsController],
    });
    expect(resolved.path).toBe("/api/docs");
    expect(resolved.jsonPath).toBe("/api/openapi.json");

    expect(() => resolveOpenApiOptions(null as never)).toThrow(/requires an options object/);
    expect(() => resolveOpenApiOptions({ title: "API", version: "1", path: "" })).toThrow(
      /non-empty string/,
    );
    expect(() => resolveOpenApiOptions({ title: "API", version: "1", path: "docs" })).toThrow(
      /must start with/,
    );
    expect(() => resolveOpenApiOptions({ title: "API", version: "1", path: "/docs?a=1" })).toThrow(
      /cannot contain/,
    );
    expect(() => resolveOpenApiOptions({ title: "API", version: "1", path: "///" })).toThrow(
      /application root/,
    );
    expect(() =>
      resolveOpenApiOptions({ title: "API", version: "1", path: "/x", jsonPath: "/x" }),
    ).toThrow(/must be different/);
    expect(() =>
      resolveOpenApiOptions({
        title: "API",
        version: "1",
        path: "/docs",
        jsonPath: "/docs/spec.json",
        renderer: new StubRenderer(),
      }),
    ).toThrow(/cannot live under/);
    expect(() =>
      resolveOpenApiOptions({ title: "API", version: "1", renderer: {} as never }),
    ).toThrow(/page\(\) and asset\(\)/);
    expect(() =>
      resolveOpenApiOptions({ title: "API", version: "1", authorize: 1 as never }),
    ).toThrow(/authorize must be a function/);
  });

  test("validates securitySchemes, security, tagGroups, servers, controllers, modules and async options", () => {
    // 非 http 方案不泄漏 scheme / bearerFormat
    const info = resolveDocumentInfo({
      title: "API",
      version: "1",
      servers: [{ url: "https://api.example.com", description: "Prod" }],
      securitySchemes: {
        key: {
          type: "apiKey",
          name: "x-key",
          in: "header",
          scheme: "bearer",
          bearerFormat: "JWT",
        } as never,
        oidc: { type: "openIdConnect", openIdConnectUrl: "https://id.example.com/.well-known" },
        mtls: { type: "mutualTLS", description: "Client cert" },
        oauth: { type: "oauth2", flows: { clientCredentials: {} } },
      },
    });
    expect(info.securitySchemes?.["key"]).toEqual({ type: "apiKey", name: "x-key", in: "header" });
    expect("scheme" in (info.securitySchemes?.["key"] ?? {})).toBe(false);
    expect("bearerFormat" in (info.securitySchemes?.["key"] ?? {})).toBe(false);
    expect(info.securitySchemes?.["oidc"]).toEqual({
      type: "openIdConnect",
      openIdConnectUrl: "https://id.example.com/.well-known",
    });
    expect(info.securitySchemes?.["mtls"]).toEqual({
      type: "mutualTLS",
      description: "Client cert",
    });

    expect(() => resolveDocumentInfo(null as never)).toThrow(/document info must be an object/);
    expect(() =>
      resolveDocumentInfo({ title: "A", version: "1", servers: "bad" as never }),
    ).toThrow(/servers must be an array/);
    expect(() =>
      resolveDocumentInfo({ title: "A", version: "1", securitySchemes: "bad" as never }),
    ).toThrow(/securitySchemes must be an object/);
    expect(() =>
      resolveDocumentInfo({
        title: "A",
        version: "1",
        securitySchemes: { "": { type: "mutualTLS" } },
      }),
    ).toThrow(/non-empty strings/);
    expect(() =>
      resolveDocumentInfo({ title: "A", version: "1", securitySchemes: { k: "bad" as never } }),
    ).toThrow(/must be an object/);
    expect(() =>
      resolveDocumentInfo({
        title: "A",
        version: "1",
        securitySchemes: { k: { type: "apiKey", name: "x", in: "body" as never } },
      }),
    ).toThrow(/header, query or cookie/);
    expect(() =>
      resolveDocumentInfo({
        title: "A",
        version: "1",
        securitySchemes: { o: { type: "openIdConnect" } as never },
      }),
    ).toThrow(/openIdConnectUrl/);

    expect(() =>
      resolveDocumentInfo({ title: "A", version: "1", security: "bad" as never }),
    ).toThrow(/security must be an array/);
    expect(() =>
      resolveDocumentInfo({ title: "A", version: "1", security: ["bad" as never] }),
    ).toThrow(/security\[0\] must be an object/);
    expect(() => resolveDocumentInfo({ title: "A", version: "1", security: [{ "": [] }] })).toThrow(
      /empty scheme name/,
    );
    expect(() =>
      resolveDocumentInfo({ title: "A", version: "1", security: [{ bearer: "bad" as never }] }),
    ).toThrow(/array of strings/);

    expect(() =>
      resolveDocumentInfo({ title: "A", version: "1", tagGroups: "bad" as never }),
    ).toThrow(/tagGroups must be an array/);
    expect(() =>
      resolveDocumentInfo({ title: "A", version: "1", tagGroups: ["bad" as never] }),
    ).toThrow(/tagGroups\[0\] must be an object/);
    expect(() =>
      resolveDocumentInfo({
        title: "A",
        version: "1",
        tagGroups: [{ name: "G", tags: "bad" as never }],
      }),
    ).toThrow(/tags must be an array/);
    expect(() =>
      resolveDocumentInfo({ title: "A", version: "1", tagGroups: [{ name: "G", tags: [""] }] }),
    ).toThrow(/non-empty string/);
    expect(() =>
      resolveDocumentInfo({
        title: "A",
        version: "1",
        tagGroups: [{ name: "G", tags: ["A", "A"] }],
      }),
    ).toThrow(/more than once/);
    expect(() =>
      resolveDocumentInfo({ title: "A", version: "1", contribute: [123 as never] }),
    ).toThrow(/DocumentFragment/);

    // controllers / modules 元素校验与去重
    const arrow = () => ({});
    expect(() =>
      resolveOpenApiOptions({ title: "A", version: "1", controllers: [arrow as never] }),
    ).toThrow(/must be a controller class/);
    expect(() =>
      resolveOpenApiOptions({ title: "A", version: "1", controllers: [123 as never] }),
    ).toThrow(/must be a controller class/);
    expect(() =>
      resolveOpenApiOptions({
        title: "A",
        version: "1",
        controllers: [{ controller: "x" as never }],
      }),
    ).toThrow(/\.controller must be a controller class/);
    expect(() =>
      resolveOpenApiOptions({
        title: "A",
        version: "1",
        controllers: [{ controller: ItemsController, module: 123 as never }],
      }),
    ).toThrow(/\.module must be/);
    class NotAModule {}
    expect(() =>
      resolveOpenApiOptions({ title: "A", version: "1", modules: "bad" as never }),
    ).toThrow(/modules must be an array/);
    expect(() =>
      resolveOpenApiOptions({ title: "A", version: "1", modules: [NotAModule as never] }),
    ).toThrow(/modules\[0\]/);

    // 省略 module 的显式条目与 modules 扫描结果去重，且用模块扫描补全 module 引用
    const merged = resolveOpenApiOptions({
      title: "A",
      version: "1",
      controllers: [{ controller: ItemsController }],
      modules: [itemsModule],
    });
    expect(merged.controllers).toHaveLength(1);
    expect(merged.controllers[0]?.module).toBe(itemsModule);

    // forRootAsync 校验
    expect(() => resolveOpenApiAsyncOptions(null as never)).toThrow(/requires an options object/);
    expect(() =>
      resolveOpenApiAsyncOptions({
        imports: "bad" as never,
        useFactory: () => ({ title: "A", version: "1" }),
      }),
    ).toThrow(/imports must be an array/);
    expect(() =>
      resolveOpenApiAsyncOptions({
        inject: "bad" as never,
        useFactory: () => ({ title: "A", version: "1" }),
      }),
    ).toThrow(/inject must be an array/);
    expect(() => resolveOpenApiAsyncOptions({ useFactory: "bad" as never })).toThrow(
      /useFactory must be a function/,
    );
    expect(() =>
      resolveOpenApiAsyncOptions({
        useFactory: ((a: string) => ({ title: a, version: "1" })) as never,
      }),
    ).toThrow(/useFactory expects 1/);
  });
});

describe("OpenApiExplorer, DocsController and OpenApiModule without sockets", () => {
  test("OpenApiExplorer handles JSON/page ETag 304, retry, error path redaction, assets and authorize", async () => {
    const renderer = new StubRenderer();
    renderer.failOnce = true;

    const config = resolveOpenApiOptions({
      title: "Direct",
      version: "1.0.0",
      controllers: [ItemsController],
      renderer,
      authorize: (req) => {
        const mode = req.headers.get("x-auth");
        if (mode === "redirect")
          return new Response(null, { status: 302, headers: { location: "/login" } });
        return mode === "ok";
      },
    });
    const generated = {
      document: {
        openapi: "3.1.0" as const,
        info: { title: "Direct", version: "1.0.0" },
        tags: [],
        paths: {},
        components: { schemas: {} },
      },
      warnings: ["sample warning"],
    };
    const explorer = new OpenApiExplorer(generated, config);

    // 鉴权拦截（404 与自定义 302）
    expect((await explorer.respondJson(new Request("http://local/openapi.json"))).status).toBe(404);
    const redir = await explorer.respondPage(
      new Request("http://local/docs", { headers: { "x-auth": "redirect" } }),
    );
    expect(redir.status).toBe(302);
    expect((await explorer.respondAsset(new Request("http://local/docs/app.js"))).status).toBe(404);

    // JSON ETag 与 304（精确、弱 ETag、逗号列表、通配符）
    const okHeaders = { "x-auth": "ok" };
    const jsonRes = await explorer.respondJson(
      new Request("http://local/openapi.json", { headers: okHeaders }),
    );
    expect(jsonRes.status).toBe(200);
    const jsonEtag = jsonRes.headers.get("etag") as string;
    expect(
      (
        await explorer.respondJson(
          new Request("http://local/openapi.json", {
            headers: { ...okHeaders, "if-none-match": `W/${jsonEtag}` },
          }),
        )
      ).status,
    ).toBe(304);
    expect(
      (
        await explorer.respondJson(
          new Request("http://local/openapi.json", {
            headers: { ...okHeaders, "if-none-match": `"other", ${jsonEtag}` },
          }),
        )
      ).status,
    ).toBe(304);
    expect(
      (
        await explorer.respondJson(
          new Request("http://local/openapi.json", {
            headers: { ...okHeaders, "if-none-match": "*" },
          }),
        )
      ).status,
    ).toBe(304);
    expect(
      (
        await explorer.respondJson(
          new Request("http://local/openapi.json", {
            headers: { ...okHeaders, "if-none-match": '"mismatch"' },
          }),
        )
      ).status,
    ).toBe(200);

    // 首次渲染失败后清除缓存，第二次重试成功并支持 ETag/304
    const firstPage = await explorer.respondPage(
      new Request("http://local/docs", { headers: okHeaders }),
    );
    expect(firstPage.status).toBe(500);
    expect(await firstPage.text()).toContain("transient failure");

    const secondPage = await explorer.respondPage(
      new Request("http://local/docs", { headers: okHeaders }),
    );
    expect(secondPage.status).toBe(200);
    const pageEtag = secondPage.headers.get("etag") as string;
    expect(pageEtag).toMatch(/^"sha256-/);
    expect(await secondPage.text()).toContain("/docs|/openapi.json|1");

    const cachedPage = await explorer.respondPage(
      new Request("http://local/docs", { headers: { ...okHeaders, "if-none-match": pageEtag } }),
    );
    expect(cachedPage.status).toBe(304);
    expect(renderer.calls).toBe(2); // 1 次失败 + 1 次成功，之后命中缓存

    // 资产路径与异常降级
    expect(
      (await explorer.respondAsset(new Request("http://local/docs/app.js", { headers: okHeaders })))
        .status,
    ).toBe(200);
    expect(
      (
        await explorer.respondAsset(
          new Request("http://local/docs/missing.js", { headers: okHeaders }),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await explorer.respondAsset(
          new Request("http://local/docs/boom.js", { headers: okHeaders }),
        )
      ).status,
    ).toBe(404);
    expect(
      (await explorer.respondAsset(new Request("http://local/docs/", { headers: okHeaders })))
        .status,
    ).toBe(404);
    expect(
      (
        await explorer.respondAsset(
          new Request("http://local/other/app.js", { headers: okHeaders }),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await explorer.respondAsset(
          new Request("http://local/docs/%E0%A4%A", { headers: okHeaders }),
        )
      ).status,
    ).toBe(404);

    // 无 renderer 形态
    const noRendererExplorer = new OpenApiExplorer(
      generated,
      resolveOpenApiOptions({ title: "NoUI", version: "1", controllers: [] }),
    );
    expect(() => noRendererExplorer.page()).toThrow(/No renderer is configured/);
    expect((await noRendererExplorer.asset("app.js")).status).toBe(404);

    // 错误页过滤文件系统路径与超长/多行堆栈
    const leakyRenderer: DocsRenderer = {
      async page() {
        throw new Error(
          `ENOENT at D:\\workspace\\secret\\app.ts and /Users/alice/secret/file.ts and /etc/passwd and file:///var/secret\n    at secretStackFrame\n${"x".repeat(600)}`,
        );
      },
      async asset() {
        return new Response("Not found", { status: 404 });
      },
    };
    const leakyExplorer = new OpenApiExplorer(
      generated,
      resolveOpenApiOptions({
        title: "Leaky",
        version: "1",
        controllers: [],
        renderer: leakyRenderer,
      }),
    );
    const errRes = await leakyExplorer.respondPage(new Request("http://local/docs"));
    const errHtml = await errRes.text();
    expect(errRes.status).toBe(500);
    expect(errHtml).not.toContain("D:\\workspace\\secret");
    expect(errHtml).not.toContain("/Users/alice/secret");
    expect(errHtml).not.toContain("/etc/passwd");
    expect(errHtml).not.toContain("file:///var/secret");
    expect(errHtml).not.toContain("secretStackFrame");
    expect(errHtml).toContain("&lt;path&gt;");

    // 超长单行错误截断
    const longRenderer: DocsRenderer = {
      async page() {
        throw "a".repeat(600);
      },
      async asset() {
        return new Response("Not found", { status: 404 });
      },
    };
    const longExplorer = new OpenApiExplorer(
      generated,
      resolveOpenApiOptions({
        title: "Long",
        version: "1",
        controllers: [],
        renderer: longRenderer,
      }),
    );
    const longHtml = await (
      await longExplorer.respondPage(new Request("http://local/docs"))
    ).text();
    expect(longHtml).toContain("…");
  });

  test("buildDocsController wires JSON-only and full docs routes with OpenApiDocs metadata", async () => {
    const renderer = new StubRenderer();
    const explorer = new OpenApiExplorer(
      {
        document: {
          openapi: "3.1.0",
          info: { title: "Ctrl", version: "1" },
          tags: [],
          paths: {},
          components: { schemas: {} },
        },
        warnings: [],
      },
      resolveOpenApiOptions({ title: "Ctrl", version: "1", controllers: [], renderer }),
    );

    const JsonCtrl = buildDocsController({
      path: "/docs",
      jsonPath: "/openapi.json",
      renderer: undefined,
    });
    const jsonRoutes = readControllerRoutes(JsonCtrl);
    expect(jsonRoutes.map((r) => r.path)).toEqual(["/openapi.json"]);
    expect(jsonRoutes.every((r) => isOpenApiDocsRoute(r))).toBe(true);
    const jsonInstance = new JsonCtrl(explorer) as {
      document(ctx: HttpContext): Promise<Response>;
    };
    expect(
      (
        await jsonInstance.document({
          request: new Request("http://local/openapi.json"),
        } as HttpContext)
      ).status,
    ).toBe(200);

    const DocsCtrl = buildDocsController({ path: "/docs", jsonPath: "/openapi.json", renderer });
    const docsRoutes = readControllerRoutes(DocsCtrl);
    expect(docsRoutes.map((r) => r.path)).toEqual(["/openapi.json", "/docs", "/docs/*"]);
    expect(docsRoutes.every((r) => isOpenApiDocsRoute(r))).toBe(true);
    const docsInstance = new DocsCtrl(explorer) as {
      document(ctx: HttpContext): Promise<Response>;
      page(ctx: HttpContext): Promise<Response>;
      asset(ctx: HttpContext): Promise<Response>;
    };
    expect(
      (
        await docsInstance.document({
          request: new Request("http://local/openapi.json"),
        } as HttpContext)
      ).status,
    ).toBe(200);
    expect(
      (await docsInstance.page({ request: new Request("http://local/docs") } as HttpContext))
        .status,
    ).toBe(200);
    expect(
      (
        await docsInstance.asset({
          request: new Request("http://local/docs/app.js"),
        } as HttpContext)
      ).status,
    ).toBe(200);
  });

  test("OpenApiModule.forRoot, forRootAsync and warning reporter work in-container without HTTP server", async () => {
    const opaque: StandardSchemaV1 = {
      "~standard": { version: 1, vendor: "opaque", validate: (v) => ({ value: v }) },
    };
    @Injectable()
    @Controller("/opaque")
    class OpaqueCtrl {
      @Post("/", { body: opaque })
      create() {
        return null;
      }
    }
    const opaqueMod = defineModule({ name: "Opaque", providers: [OpaqueCtrl] });

    // 1. 同步 forRoot + bootstrap warning 上报
    const logged: unknown[][] = [];
    const noop = (): void => {};
    const syncSetup = OpenApiModule.forRoot({
      title: "Sync",
      version: "1",
      modules: [opaqueMod],
    });
    const syncApp = createApp(
      { name: "Root", imports: [opaqueMod, syncSetup] },
      {
        logger: createLogger({
          level: "warn",
          console: {
            debug: noop,
            info: noop,
            warn: (...a) => {
              logged.push(a);
            },
            error: noop,
          },
        }),
      },
    );
    apps.push(syncApp);
    await syncApp.init();
    await syncApp.start();
    expect(syncApp.get(OpenApiExplorer).warnings.length).toBeGreaterThan(0);
    expect(logged.some(([msg]) => String(msg).startsWith("OpenAPI:"))).toBe(true);

    // 2. 含 contribute 的 forRoot 异步 Explorer
    const contribSetup = OpenApiModule.forRoot({
      title: "Contrib",
      version: "1",
      modules: [itemsModule],
      contribute: [
        async () => ({
          paths: {
            "/ext": { get: { operationId: "ext", responses: { "200": { description: "OK" } } } },
          },
        }),
      ],
    });
    const contribApp = createApp(
      { name: "Root", imports: [itemsModule, contribSetup] },
      { logger: createLogger({ level: "silent" }) },
    );
    apps.push(contribApp);
    await contribApp.init();
    expect(contribApp.get(OpenApiExplorer).document.paths["/ext"]).toBeDefined();

    // 3. forRootAsync 从 DI 容器读取配置
    const CFG = createToken<{ title: string; version: string }>("test:cfg");
    const cfgMod = defineModule({
      name: "Cfg",
      providers: [{ provide: CFG, useValue: { title: "FromDI", version: "3.0" } }],
      exports: [CFG],
    });
    const asyncSetup = OpenApiModule.forRootAsync({
      modules: [itemsModule],
      imports: [cfgMod],
      inject: [CFG],
      useFactory: async (cfg) => ({ title: cfg.title, version: cfg.version }),
    });
    const asyncApp = createApp(
      { name: "Root", imports: [itemsModule, asyncSetup] },
      { logger: createLogger({ level: "silent" }) },
    );
    apps.push(asyncApp);
    await asyncApp.init();
    expect(asyncApp.get(OpenApiExplorer).document.info).toEqual({
      title: "FromDI",
      version: "3.0",
    });

    // 4. 路由冲突检测（docs 路径与 jsonPath）
    @Controller("/docs/conflict")
    class DocsConflictCtrl {
      @Get("/")
      index() {
        return null;
      }
    }
    expect(() =>
      OpenApiModule.forRoot({
        title: "API",
        version: "1",
        controllers: [DocsConflictCtrl],
        renderer: new StubRenderer(),
      }),
    ).toThrow(/conflicts with the OpenAPI page\/assets path/);

    @Controller("")
    class JsonConflictCtrl {
      @Get("/openapi.json")
      index() {
        return null;
      }
    }
    expect(() =>
      OpenApiModule.forRoot({
        title: "API",
        version: "1",
        controllers: [JsonConflictCtrl],
      }),
    ).toThrow(/conflicts with the OpenAPI document path/);
  });
});

describe("CLI run() in-process coverage and flag hardening", () => {
  const captureRun = async (argv: readonly string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...args: unknown[]) => {
      out.push(args.map(String).join(" "));
    };
    console.error = (...args: unknown[]) => {
      err.push(args.map(String).join(" "));
    };
    try {
      const code = await run(argv);
      return { code, stdout: out.join("\n"), stderr: err.join("\n") };
    } finally {
      console.log = origLog;
      console.error = origErr;
    }
  };

  test("rejects unknown single/double-dash flags, empty --out=/--export=, invalid --format and extra args", async () => {
    expect((await captureRun(["-x"])).stderr).toContain("Unknown option: -x");
    expect((await captureRun(["--unknown"])).stderr).toContain("Unknown option: --unknown");
    expect((await captureRun(["--out="])).stderr).toContain("--out requires a value");
    expect((await captureRun(["--out", "-h"])).stderr).toContain("--out requires a value");
    expect((await captureRun(["--out"])).stderr).toContain("--out requires a value");
    expect((await captureRun(["--format=xml"])).stderr).toContain("--format must be json or yaml");
    expect((await captureRun(["--export="])).stderr).toContain("--export requires a name");
    expect((await captureRun(["a.ts", "b.ts"])).stderr).toContain("Unexpected argument: b.ts");
    expect((await captureRun(["-h"])).code).toBe(0);
    expect((await captureRun(["--stdout"])).code).toBe(1);
  });

  test("supports --yaml, --json, --format, -- separator, modules config, default export, warnings and bad exports", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sunx-openapi-cli-unit-"));
    tempDirs.push(dir);

    const modEntry = join(import.meta.dir, "fixtures", "cli-modules-entry.ts");
    const emptyEntry = join(import.meta.dir, "fixtures", "cli-empty-entry.ts");

    const yamlRes = await captureRun(["--yaml", "--stdout", "--", modEntry]);
    expect(yamlRes.code).toBe(0);
    expect((Bun.YAML.parse(yamlRes.stdout) as OpenApiDocument).paths["/mod"]).toBeDefined();

    const formatRes = await captureRun([modEntry, "--format", "yaml", "--stdout"]);
    expect(formatRes.code).toBe(0);
    expect((Bun.YAML.parse(formatRes.stdout) as OpenApiDocument).info.title).toBe("DefaultMod");

    const yamlOut = join(dir, "inferred.yml");
    const inferredRes = await captureRun([modEntry, "--out", yamlOut]);
    expect(inferredRes.code).toBe(0);
    expect((Bun.YAML.parse(await readFile(yamlOut, "utf8")) as OpenApiDocument).info.title).toBe(
      "DefaultMod",
    );

    const jsonOut = join(dir, "out.json");
    const jsonRes = await captureRun([modEntry, "--json", `--out=${jsonOut}`]);
    expect(jsonRes.code).toBe(0);
    expect(jsonRes.stdout).toContain("wrote");
    expect((JSON.parse(await readFile(jsonOut, "utf8")) as OpenApiDocument).info.title).toBe(
      "DefaultMod",
    );

    const warnRes = await captureRun([modEntry, "--export", "noControllers", "--stdout"]);
    expect(warnRes.code).toBe(0);
    expect(warnRes.stderr).toContain("warning:");

    const missingExport = await captureRun([modEntry, "--export=doesNotExist", "--stdout"]);
    expect(missingExport.code).toBe(1);
    expect(missingExport.stderr).toContain('no export "doesNotExist"');

    const badObj = await captureRun([modEntry, "--export=notObject", "--stdout"]);
    expect(badObj.code).toBe(1);
    expect(badObj.stderr).toContain("OpenAPI config must be an object");

    const missingDefault = await captureRun([emptyEntry, "--stdout"]);
    expect(missingDefault.code).toBe(1);
    expect(missingDefault.stderr).toContain("must export `openapi` or `default`");

    const missingEntry = await captureRun(["definitely-missing-entry.ts", "--stdout"]);
    expect(missingEntry.code).toBe(1);
    expect(missingEntry.stderr).toContain("Cannot resolve definitely-missing-entry.ts");

    // 相对路径（无前导 ./）优先从当前目录解析本地文件
    const relRes = await captureRun(["test/fixtures/cli-entry.ts", "--stdout"]);
    expect(relRes.code).toBe(0);
    expect(relRes.stdout).toContain("CLI API");
  });

  test("generateDocument and OpenApiModule introspect functional defineController without instantiating dependencies", () => {
    const REPO = createToken<{ list(): string[] }>("openapi:func-repo");
    const bodySchema: StandardSchemaV1<unknown, { readonly title: string }> = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: (value) => ({ value: value as { readonly title: string } }),
        jsonSchema: {
          input: () => ({ type: "object", properties: { title: { type: "string" } } }),
          output: () => ({ type: "object", properties: { title: { type: "string" } } }),
        },
      },
    };

    const BooksController = defineController(
      {
        path: "/books",
        inject: [REPO],
        excludes: ["/debug"],
      },
      (r, repo) => {
        r.get(
          "/",
          {
            name: "list",
            decorators: [ApiDoc({ summary: "List books" })],
          },
          () => repo.list(),
        );
        r.post("/", { name: "create", body: bodySchema }, (ctx) => ctx.body);
        r.get("/debug", () => ({ debug: true }));
      },
    );

    const { document } = generateDocument({
      title: "Books API",
      version: "1.0.0",
      controllers: [BooksController],
    });
    expect(Object.keys(document.paths)).toEqual(["/books"]);
    expect(document.paths["/books"]?.get?.operationId).toBe("BooksController_list");
    expect(document.paths["/books"]?.get?.summary).toBe("List books");
    expect(document.paths["/books"]?.get?.tags).toEqual(["Books"]);
    expect(document.paths["/books"]?.post?.operationId).toBe("BooksController_create");
    expect(document.paths["/books"]?.post?.requestBody).toBeDefined();
  });
});
