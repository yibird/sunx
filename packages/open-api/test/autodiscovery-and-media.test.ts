import { afterEach, describe, expect, test } from "bun:test";
import {
  createApp,
  createLogger,
  createToken,
  defineModule,
  Injectable,
  Module,
  type Application,
  type DynamicModule,
  type ModuleDefinition,
} from "@sunxjs/core";
import {
  Controller,
  createSchemaAdapter,
  defineController,
  Get,
  HttpModule,
  HttpServer,
  Post,
  type HttpContext,
  type JsonSchema,
  type MetadataKey,
  type RouteInfo,
  type StandardSchemaV1,
} from "@sunxjs/http";
import {
  ApiDoc,
  generateDocument,
  generateDocumentAsync,
  OpenApiDefinitionError,
  OpenApiExplorer,
  OpenApiModule,
  type DocsRenderer,
  type OpenApiDocument,
  type PageOptions,
} from "../index.ts";
import { generateDocumentFromRoutes } from "../src/generate/document.ts";
import { resolveDocumentInfo } from "../src/options/resolve.ts";

const apps: Application[] = [];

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
});

const schemaWith = (json: JsonSchema): StandardSchemaV1 => ({
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (value) => ({ value }),
    jsonSchema: { input: () => json, output: () => json },
  },
});

const opaque: StandardSchemaV1 = {
  "~standard": {
    version: 1,
    vendor: "opaque",
    validate: (value) => ({ value }),
  },
};

class MemoryRenderer implements DocsRenderer {
  async page(_document: OpenApiDocument, options: PageOptions): Promise<string> {
    return `<!doctype html><html><body>${options.mountedAt}|${options.jsonHref}</body></html>`;
  }

  async asset(name: string): Promise<Response> {
    return name === "app.js"
      ? new Response("console.log('ok');", { headers: { "content-type": "text/javascript" } })
      : new Response("Not found", { status: 404 });
  }
}

describe("Direct DynamicModule imports and app-wide auto-discovery", () => {
  @Injectable()
  class PlainService {
    value() {
      return 42;
    }
  }

  @Injectable()
  @Controller("/users")
  class AutoUsersController {
    @Get("/")
    list() {
      return [{ id: "1" }];
    }

    @Get("/:id")
    find(ctx: HttpContext<{ id: string }>) {
      return { id: ctx.params.id };
    }
  }

  @Injectable()
  @Controller("/orders")
  class AutoOrdersController {
    @Get("/")
    list() {
      return [];
    }
  }

  @Injectable()
  @Controller("/billing")
  class SymbolTokenController {
    @Get("/invoices")
    invoices() {
      return [];
    }
  }

  const BILLING_CTRL = createToken<SymbolTokenController>("test:billing-ctrl");

  test("imports: [OpenApiModule.forRoot(...)] works directly and auto-discovers nested modules", async () => {
    const leafModule = defineModule({
      name: "Billing",
      providers: [PlainService, { provide: BILLING_CTRL, useClass: SymbolTokenController }],
    });

    @Module({
      imports: [leafModule],
      providers: [AutoOrdersController],
    })
    class OrdersFeatureModule {}

    const baseUsers = defineModule({
      name: "BaseUsers",
      imports: [OrdersFeatureModule],
      providers: [AutoUsersController],
    });

    const app = createApp(
      {
        name: "Root",
        imports: [
          baseUsers,
          HttpModule.forRoot(),
          OpenApiModule.forRoot({
            title: "Auto App",
            version: "2.0.0",
            renderer: new MemoryRenderer(),
          }),
        ],
      },
      { logger: createLogger({ level: "silent" }) },
    );
    apps.push(app);
    await app.init();

    const explorer = app.get(OpenApiExplorer);
    expect(Object.keys(explorer.document.paths)).toEqual([
      "/billing/invoices",
      "/orders",
      "/users",
      "/users/{id}",
    ]);
    expect(JSON.stringify(explorer.document)).not.toContain("/openapi.json");
    expect(JSON.stringify(explorer.document)).not.toContain("/docs");

    const server = app.get(HttpServer);
    const jsonRes = await server.fetch("/openapi.json");
    expect(jsonRes.status).toBe(200);
    const doc = (await jsonRes.json()) as OpenApiDocument;
    expect(Object.keys(doc.paths)).toEqual([
      "/billing/invoices",
      "/orders",
      "/users",
      "/users/{id}",
    ]);

    const pageRes = await server.fetch("/docs");
    expect(pageRes.status).toBe(200);
    expect(await pageRes.text()).toContain("/docs|/openapi.json");

    const assetRes = await server.fetch("/docs/app.js");
    expect(assetRes.status).toBe(200);

    const userRes = await server.fetch("/users/42");
    expect(userRes.status).toBe(200);
    expect(await userRes.json()).toEqual({ id: "42" });
  });

  test("supports direct imports: [openApi] with explicit HttpModule modules scoping", async () => {
    const feature = defineModule({ name: "Users", providers: [AutoUsersController] });

    const openApi = OpenApiModule.forRoot({ title: "Direct", version: "1.0.0" });
    const directApp = createApp(
      {
        name: "Root",
        imports: [
          feature,
          HttpModule.forRoot({
            modules: [feature, openApi],
          }),
          openApi,
        ],
      },
      { logger: createLogger({ level: "silent" }) },
    );
    apps.push(directApp);
    await directApp.init();
    const directDoc = (await (
      await directApp.get(HttpServer).fetch("/openapi.json")
    ).json()) as OpenApiDocument;
    expect(Object.keys(directDoc.paths)).toEqual(["/users", "/users/{id}"]);
  });

  test("autoDiscover: false disables discovery; autoDiscover: true merges explicit and discovered controllers", async () => {
    const feature = defineModule({ name: "Users", providers: [AutoUsersController] });

    const disabledApp = createApp(
      {
        name: "Root",
        imports: [
          feature,
          OpenApiModule.forRoot({
            title: "Disabled",
            version: "1.0.0",
            autoDiscover: false,
          }),
        ],
      },
      { logger: createLogger({ level: "silent" }) },
    );
    apps.push(disabledApp);
    await disabledApp.init();
    expect(disabledApp.get(OpenApiExplorer).document.paths).toEqual({});

    const mergedApp = createApp(
      {
        name: "Root",
        imports: [
          feature,
          OpenApiModule.forRoot({
            title: "Merged",
            version: "1.0.0",
            controllers: [AutoUsersController, AutoOrdersController],
            autoDiscover: true,
            contribute: [
              async () => ({
                paths: {
                  "/extra": {
                    get: { operationId: "extra", responses: { "200": { description: "OK" } } },
                  },
                },
              }),
            ],
          }),
        ],
      },
      { logger: createLogger({ level: "silent" }) },
    );
    apps.push(mergedApp);
    await mergedApp.init();
    expect(Object.keys(mergedApp.get(OpenApiExplorer).document.paths)).toEqual([
      "/extra",
      "/orders",
      "/users",
      "/users/{id}",
    ]);
  });

  test("forRootAsync works directly in imports with app-wide auto-discovery and injected config", async () => {
    const CFG = createToken<{ title: string; version: string; prefix: string }>("test:auto-cfg");
    const cfgModule = defineModule({
      name: "Config",
      providers: [
        { provide: CFG, useValue: { title: "Async Auto", version: "3.0.0", prefix: "/api/v2" } },
      ],
      exports: [CFG],
    });
    const feature = defineModule({ name: "Orders", providers: [AutoOrdersController] });

    const app = createApp(
      {
        name: "Root",
        imports: [
          feature,
          HttpModule.forRoot({ prefix: "/api/v2" }),
          OpenApiModule.forRootAsync({
            imports: [cfgModule],
            inject: [CFG],
            renderer: new MemoryRenderer(),
            useFactory: async (cfg) => ({
              title: cfg.title,
              version: cfg.version,
              prefix: cfg.prefix,
            }),
          }),
        ],
      },
      { logger: createLogger({ level: "silent" }) },
    );
    apps.push(app);
    await app.init();

    const server = app.get(HttpServer);
    const res = await server.fetch("/api/v2/openapi.json");
    expect(res.status).toBe(200);
    const doc = (await res.json()) as OpenApiDocument;
    expect(doc.info).toEqual({ title: "Async Auto", version: "3.0.0" });
    expect(Object.keys(doc.paths)).toEqual(["/api/v2/orders"]);

    const pageRes = await server.fetch("/api/v2/docs");
    expect(pageRes.status).toBe(200);
    expect(await pageRes.text()).toContain("/api/v2/docs|/api/v2/openapi.json");

    const assetRes = await server.fetch("/api/v2/docs/app.js");
    expect(assetRes.status).toBe(200);
  });

  test("auto-discovery detects docs route collisions during init", async () => {
    @Injectable()
    @Controller("")
    class CollidingController {
      @Get("/openapi.json")
      conflict() {
        return {};
      }
    }
    const collidingMod = defineModule({ name: "Collide", providers: [CollidingController] });
    const app = createApp(
      {
        name: "Root",
        imports: [collidingMod, OpenApiModule.forRoot({ title: "API", version: "1.0.0" })],
      },
      { logger: createLogger({ level: "silent" }) },
    );
    apps.push(app);
    await expect(app.init()).rejects.toThrow(/conflicts with the OpenAPI document path/);
  });
});

describe("Recursive nested module discovery with cycle safety", () => {
  @Controller("/a")
  class AController {
    @Get("/")
    getA() {
      return null;
    }
  }
  @Controller("/b")
  class BController {
    @Get("/")
    getB() {
      return null;
    }
  }
  @Controller("/c")
  class CController {
    @Get("/")
    getC() {
      return null;
    }
  }
  @Controller("/d")
  class DController {
    @Get("/")
    getD() {
      return null;
    }
  }

  test("recursively traverses nested defineModule, @Module classes, DynamicModule and deduplicates diamonds", async () => {
    const sharedC = defineModule({ name: "SharedC", providers: [CController] });
    const baseD = defineModule({ name: "BaseD", imports: [sharedC], providers: [DController] });
    const dynamicD: DynamicModule = {
      module: baseD,
      imports: [sharedC],
    };

    @Module({ imports: [sharedC, dynamicD], providers: [BController] })
    class FeatureBModule {}

    const root = defineModule({
      name: "RootFeature",
      imports: [FeatureBModule, sharedC],
      providers: [AController],
    });

    const syncDoc = generateDocument({ title: "Nested", version: "1", modules: [root] });
    expect(Object.keys(syncDoc.document.paths)).toEqual(["/a", "/b", "/c", "/d"]);

    const asyncDoc = await generateDocumentAsync({
      title: "Nested",
      version: "1",
      modules: [root],
    });
    expect(Object.keys(asyncDoc.document.paths)).toEqual(["/a", "/b", "/c", "/d"]);

    // recursive: false 仅扫描列出的顶层模块
    const shallow = generateDocument({
      title: "Shallow",
      version: "1",
      modules: [root],
      recursive: false,
    });
    expect(Object.keys(shallow.document.paths)).toEqual(["/a"]);
  });

  test("handles cyclic module imports safely without infinite recursion", () => {
    const cycleA: { name: string; imports: ModuleDefinition[]; providers: (typeof AController)[] } =
      {
        name: "CycleA",
        imports: [],
        providers: [AController],
      };
    const cycleB: { name: string; imports: ModuleDefinition[]; providers: (typeof BController)[] } =
      {
        name: "CycleB",
        imports: [cycleA],
        providers: [BController],
      };
    cycleA.imports.push(cycleB);

    const { document } = generateDocument({
      title: "Cyclic",
      version: "1",
      modules: [cycleA],
    });
    expect(Object.keys(document.paths)).toEqual(["/a", "/b"]);
  });

  test("skips OpenAPI's own docs controller when walking a root module that imports OpenApiModule", () => {
    const openApi = OpenApiModule.forRoot({
      title: "Inner",
      version: "1",
      controllers: [AController],
      renderer: new MemoryRenderer(),
    });
    const root = defineModule({
      name: "FullRoot",
      imports: [openApi],
      providers: [BController],
    });
    const { document } = generateDocument({
      title: "Outer",
      version: "1",
      modules: [root],
    });
    expect(Object.keys(document.paths)).toEqual(["/b"]);
    expect(JSON.stringify(document)).not.toContain("/openapi.json");
    expect(JSON.stringify(document)).not.toContain("/docs");
  });

  test("tolerates malformed nested imports inside module definitions without crashing", () => {
    const weirdBase = { name: "WeirdBase", imports: [null as never] };
    const weirdDyn: DynamicModule = {
      module: weirdBase,
      imports: [123 as never],
      providers: [AController],
    };
    const { document } = generateDocument({
      title: "Weird",
      version: "1",
      modules: [weirdDyn],
    });
    expect(Object.keys(document.paths)).toEqual(["/a"]);
  });
});

describe("Global route prefix support", () => {
  @Injectable()
  @Controller("/users")
  class PrefixedUsersController {
    @Get("/")
    list() {
      return [];
    }

    @Get("/:id")
    find() {
      return null;
    }
  }

  @Controller("")
  class RootController {
    @Get("/")
    home() {
      return null;
    }
  }

  test("prefixes paths in generateDocument, generateDocumentAsync and OpenApiModule", async () => {
    const { document } = generateDocument({
      title: "Prefixed",
      version: "1.0.0",
      prefix: "api/v1/",
      controllers: [PrefixedUsersController, RootController],
    });
    expect(Object.keys(document.paths)).toEqual(["/api/v1", "/api/v1/users", "/api/v1/users/{id}"]);

    // 根路径 "/" 与空字符串视为无前缀
    const noPrefix = await generateDocumentAsync({
      title: "NoPrefix",
      version: "1.0.0",
      prefix: "///",
      controllers: [PrefixedUsersController],
    });
    expect(Object.keys(noPrefix.document.paths)).toEqual(["/users", "/users/{id}"]);

    // 完整集成：HttpModule + OpenApiModule 共用 prefix
    const feature = defineModule({ name: "Users", providers: [PrefixedUsersController] });
    const app = createApp(
      {
        name: "Root",
        imports: [
          feature,
          HttpModule.forRoot({ prefix: "/api/v1" }),
          OpenApiModule.forRoot({
            title: "Prefixed Runtime",
            version: "1.0.0",
            prefix: "//api///v1//",
            renderer: new MemoryRenderer(),
          }),
        ],
      },
      { logger: createLogger({ level: "silent" }) },
    );
    apps.push(app);
    await app.init();

    const server = app.get(HttpServer);
    const jsonRes = await server.fetch("/api/v1/openapi.json");
    expect(jsonRes.status).toBe(200);
    expect(Object.keys(((await jsonRes.json()) as OpenApiDocument).paths)).toEqual([
      "/api/v1/users",
      "/api/v1/users/{id}",
    ]);

    const pageRes = await server.fetch("/api/v1/docs");
    expect(pageRes.status).toBe(200);
    expect(await pageRes.text()).toContain("/api/v1/docs|/api/v1/openapi.json");

    // 资产路径同时兼容带前缀与反代剥离前缀后的请求
    const prefixedAsset = await server.fetch("/api/v1/docs/app.js");
    expect(prefixedAsset.status).toBe(200);
    const unprefixedAsset = await app
      .get(OpenApiExplorer)
      .respondAsset(new Request("http://local/docs/app.js"));
    expect(unprefixedAsset.status).toBe(200);
  });

  test("validates docs route collisions with prefix and supports HttpServer prefix fallback", async () => {
    @Controller("/docs")
    class DocsSubController {
      @Get("/sub")
      sub() {
        return null;
      }
    }

    expect(() =>
      OpenApiModule.forRoot({
        title: "API",
        version: "1",
        prefix: "/api/v1",
        renderer: new MemoryRenderer(),
        controllers: [DocsSubController],
      }),
    ).toThrow(/conflicts with the OpenAPI page\/assets path "\/api\/v1\/docs"/);

    // prefix 本身是 "/docs" 时，用户路由 "/docs/users" 不应与 "/docs/docs" 产生误报冲突
    expect(() =>
      OpenApiModule.forRoot({
        title: "API",
        version: "1",
        prefix: "/docs",
        renderer: new MemoryRenderer(),
        controllers: [PrefixedUsersController],
      }),
    ).not.toThrow();

    // 当可见作用域内的 HttpServer 暴露 prefix 时自动对齐
    const httpModule = HttpModule.forRoot({ prefix: "/from-server" });
    const feature = defineModule({ name: "Users", providers: [PrefixedUsersController] });
    const app = createApp(
      {
        name: "Root",
        imports: [
          feature,
          OpenApiModule.forRootAsync({
            imports: [httpModule],
            useFactory: () => ({ title: "ServerPrefix", version: "1.0.0" }),
          }),
        ],
      },
      { logger: createLogger({ level: "silent" }) },
    );
    apps.push(app);
    await app.init();
    expect(Object.keys(app.get(OpenApiExplorer).document.paths)).toEqual([
      "/from-server/users",
      "/from-server/users/{id}",
    ]);
  });

  test("forRootAsync explicit mode re-applies prefix returned by factory", async () => {
    const app = createApp(
      {
        name: "Root",
        imports: [
          OpenApiModule.forRootAsync({
            controllers: [PrefixedUsersController],
            useFactory: () => ({ title: "FactoryPrefix", version: "1.0.0", prefix: "/v3" }),
          }),
        ],
      },
      { logger: createLogger({ level: "silent" }) },
    );
    apps.push(app);
    await app.init();
    expect(Object.keys(app.get(OpenApiExplorer).document.paths)).toEqual([
      "/v3/users",
      "/v3/users/{id}",
    ]);
  });

  test("rejects invalid prefix, autoDiscover and recursive options", () => {
    expect(() =>
      OpenApiModule.forRoot({ title: "API", version: "1", prefix: 123 as never }),
    ).toThrow(OpenApiDefinitionError);
    expect(() => OpenApiModule.forRoot({ title: "API", version: "1", prefix: "/api?x=1" })).toThrow(
      /prefix cannot contain/,
    );
    expect(() =>
      OpenApiModule.forRoot({ title: "API", version: "1", autoDiscover: "yes" as never }),
    ).toThrow(/autoDiscover must be a boolean/);
    expect(() =>
      OpenApiModule.forRoot({ title: "API", version: "1", recursive: "no" as never }),
    ).toThrow(/recursive must be a boolean/);
  });
});

describe("Multi-content-type requestBody support", () => {
  const fileFormSchema = schemaWith({
    $id: "AvatarUpload",
    type: "object",
    properties: {
      avatar: { type: "string", format: "binary" },
      caption: { type: "string" },
    },
    required: ["avatar"],
  });

  const multiFileSchema = schemaWith({
    type: "object",
    properties: {
      files: { type: "array", items: { type: "string", format: "binary" } },
    },
    required: ["files"],
  });

  const nullableFileSchema = schemaWith({
    type: "object",
    properties: {
      attachment: {
        anyOf: [{ $ref: "#/$defs/BinaryBlob" }, { type: "null" }],
      },
    },
    $defs: {
      BinaryBlob: { type: "string", contentEncoding: "binary" },
    },
  });

  const contentMediaPropSchema = schemaWith({
    type: "object",
    properties: {
      image: { type: "string", contentMediaType: "image/png" },
    },
  });

  const rawBinarySchema = createSchemaAdapter((value) => ({ value }), {
    jsonSchema: { type: "string", format: "binary" },
  });

  const contentEncodingBinarySchema = createSchemaAdapter((value) => ({ value }), {
    jsonSchema: { type: "string", contentEncoding: "binary" },
  });

  const plainTextSchema = createSchemaAdapter((value) => ({ value }), {
    jsonSchema: { type: "string", contentMediaType: "text/plain" },
  });

  const urlEncodedSchema = schemaWith({
    type: "object",
    contentMediaType: "application/x-www-form-urlencoded",
    properties: {
      username: { type: "string" },
      password: { type: "string" },
    },
    required: ["username", "password"],
  });

  const simpleObjectSchema = schemaWith({
    type: "object",
    properties: { key: { type: "string" } },
    required: ["key"],
  });

  @ApiDoc({ bodyContentType: "text/plain" })
  @Controller("/media")
  class MediaController {
    @Post("/inherited", { body: simpleObjectSchema })
    inherited() {
      return null;
    }

    @ApiDoc({ bodyContentType: "application/x-www-form-urlencoded" })
    @Post("/form-override", { body: simpleObjectSchema })
    formOverride() {
      return null;
    }

    @ApiDoc({ bodyContentType: "multipart/form-data" })
    @Post("/opaque-multipart", { body: opaque })
    opaqueMultipart() {
      return null;
    }

    @ApiDoc({ bodyContentType: "application/json" })
    @Post("/force-json", { body: fileFormSchema })
    forceJson() {
      return null;
    }
  }

  @Controller("/auto-media")
  class AutoMediaController {
    @Post("/avatar", { body: fileFormSchema })
    uploadAvatar() {
      return null;
    }

    @Post("/gallery", { body: multiFileSchema })
    uploadGallery() {
      return null;
    }

    @Post("/nullable-file", { body: nullableFileSchema })
    uploadNullable() {
      return null;
    }

    @Post("/image-prop", { body: contentMediaPropSchema })
    uploadImageProp() {
      return null;
    }

    @Post("/raw-binary", { body: rawBinarySchema })
    uploadRawBinary() {
      return null;
    }

    @Post("/encoding-binary", { body: contentEncodingBinarySchema })
    uploadEncodingBinary() {
      return null;
    }

    @Post("/text", { body: plainTextSchema })
    postText() {
      return null;
    }

    @Post("/urlencoded", { body: urlEncodedSchema })
    postForm() {
      return null;
    }

    @Post("/json", { body: simpleObjectSchema })
    postJson() {
      return null;
    }

    @ApiDoc({ bodyContentType: "application/octet-stream" })
    @Post("/explicit-octets", { body: opaque })
    explicitOctets() {
      return null;
    }

    @ApiDoc({ bodyContentType: "   " })
    @Post("/blank-override", { body: simpleObjectSchema })
    blankOverride() {
      return null;
    }
  }

  test("supports explicit @ApiDoc({ bodyContentType }) with class inheritance and method overrides", () => {
    const { document } = generateDocument({
      title: "Media",
      version: "1",
      controllers: [MediaController],
    });

    expect(
      Object.keys(document.paths["/media/inherited"]?.post?.requestBody?.content ?? {}),
    ).toEqual(["text/plain"]);
    expect(
      Object.keys(document.paths["/media/form-override"]?.post?.requestBody?.content ?? {}),
    ).toEqual(["application/x-www-form-urlencoded"]);
    expect(
      Object.keys(document.paths["/media/opaque-multipart"]?.post?.requestBody?.content ?? {}),
    ).toEqual(["multipart/form-data"]);
    expect(
      Object.keys(document.paths["/media/force-json"]?.post?.requestBody?.content ?? {}),
    ).toEqual(["application/json"]);
  });

  test("auto-detects multipart/form-data, application/octet-stream, text/plain and urlencoded from JSON Schema", () => {
    const { document } = generateDocument({
      title: "AutoMedia",
      version: "1",
      controllers: [AutoMediaController],
    });

    expect(document.paths["/auto-media/avatar"]?.post?.requestBody).toEqual({
      required: true,
      content: {
        "multipart/form-data": { schema: { $ref: "#/components/schemas/AvatarUpload" } },
      },
    });
    expect(
      Object.keys(document.paths["/auto-media/gallery"]?.post?.requestBody?.content ?? {}),
    ).toEqual(["multipart/form-data"]);
    expect(
      Object.keys(document.paths["/auto-media/nullable-file"]?.post?.requestBody?.content ?? {}),
    ).toEqual(["multipart/form-data"]);
    expect(
      Object.keys(document.paths["/auto-media/image-prop"]?.post?.requestBody?.content ?? {}),
    ).toEqual(["multipart/form-data"]);
    expect(
      Object.keys(document.paths["/auto-media/raw-binary"]?.post?.requestBody?.content ?? {}),
    ).toEqual(["application/octet-stream"]);
    expect(
      Object.keys(document.paths["/auto-media/encoding-binary"]?.post?.requestBody?.content ?? {}),
    ).toEqual(["application/octet-stream"]);
    expect(
      Object.keys(document.paths["/auto-media/text"]?.post?.requestBody?.content ?? {}),
    ).toEqual(["text/plain"]);
    expect(
      Object.keys(document.paths["/auto-media/urlencoded"]?.post?.requestBody?.content ?? {}),
    ).toEqual(["application/x-www-form-urlencoded"]);
    expect(
      Object.keys(document.paths["/auto-media/json"]?.post?.requestBody?.content ?? {}),
    ).toEqual(["application/json"]);
    expect(
      Object.keys(document.paths["/auto-media/explicit-octets"]?.post?.requestBody?.content ?? {}),
    ).toEqual(["application/octet-stream"]);
    // 空白 bodyContentType 被忽略，回退到 application/json
    expect(
      Object.keys(document.paths["/auto-media/blank-override"]?.post?.requestBody?.content ?? {}),
    ).toEqual(["application/json"]);
  });

  test("honors RouteInfo bodyContentType, bodyKind and limits metadata when supplied", () => {
    const baseRoute = (path: string, handler: string, extra: Record<string, unknown>): RouteInfo =>
      Object.freeze({
        method: "POST",
        path,
        controller: "SyntheticController",
        handler,
        module: "Synthetic",
        metadata: new Map(),
        sse: false,
        jsonSchema: { body: { type: "object", properties: { a: { type: "string" } } } },
        ...extra,
      }) as RouteInfo;

    const routes: readonly RouteInfo[] = [
      baseRoute("/by-content-type", "byContentType", { bodyContentType: "application/xml" }),
      baseRoute("/by-kind-multipart", "byKindMultipart", { bodyKind: "multipart" }),
      baseRoute("/by-kind-form", "byKindForm", { bodyKind: "form" }),
      baseRoute("/by-kind-text", "byKindText", { bodyKind: "text" }),
      baseRoute("/by-kind-bytes", "byKindBytes", { bodyKind: "bytes" }),
      baseRoute("/by-limits", "byLimits", { limits: { maxFileSize: 1024 } }),
    ];

    const { document } = generateDocumentFromRoutes(
      routes,
      resolveDocumentInfo({ title: "Synthetic", version: "1" }),
    );
    expect(
      Object.keys(document.paths["/by-content-type"]?.post?.requestBody?.content ?? {}),
    ).toEqual(["application/xml"]);
    expect(
      Object.keys(document.paths["/by-kind-multipart"]?.post?.requestBody?.content ?? {}),
    ).toEqual(["multipart/form-data"]);
    expect(Object.keys(document.paths["/by-kind-form"]?.post?.requestBody?.content ?? {})).toEqual([
      "application/x-www-form-urlencoded",
    ]);
    expect(Object.keys(document.paths["/by-kind-text"]?.post?.requestBody?.content ?? {})).toEqual([
      "text/plain",
    ]);
    expect(Object.keys(document.paths["/by-kind-bytes"]?.post?.requestBody?.content ?? {})).toEqual(
      ["application/octet-stream"],
    );
    expect(Object.keys(document.paths["/by-limits"]?.post?.requestBody?.content ?? {})).toEqual([
      "multipart/form-data",
    ]);
  });

  test("excludes controllers marked with cross-package Symbol.for('sunx:openapi:exclude') from paths and tags", () => {
    const EXCLUDE_KEY = Symbol.for("sunx:openapi:exclude") as MetadataKey<boolean>;
    const InternalDevTools = defineController(
      { name: "DevToolsController", path: "/__sunx", metadata: [[EXCLUDE_KEY, true]] },
      (r) => {
        r.get("/", () => "ui");
        r.get("/api/routes", () => ({ routes: [] }));
      },
    );
    const InternalMcp = defineController(
      { name: "McpHttpController", path: "/mcp", metadata: [[EXCLUDE_KEY, true]] },
      (r) => {
        r.post("/", () => ({ jsonrpc: "2.0" }));
      },
    );
    const PublicCtrl = defineController({ name: "OrdersController", path: "/orders" }, (r) => {
      r.get("/", () => []);
    });

    const { document } = generateDocument({
      title: "Clean API",
      version: "1.0.0",
      controllers: [InternalDevTools, InternalMcp, PublicCtrl],
    });
    expect(Object.keys(document.paths)).toEqual(["/orders"]);
    expect((document.tags ?? []).map((t) => t.name)).toEqual(["Orders"]);
  });
});
