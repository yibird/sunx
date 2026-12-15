import { describe, expect, test } from "bun:test";
import { defineModule, Module } from "@sunxjs/core";
import {
  Controller,
  createSchemaAdapter,
  Get,
  Post,
  type JsonSchema,
  type StandardSchemaV1,
} from "@sunxjs/http";
import {
  ApiDoc,
  ApiResponse,
  embedJson,
  generateDocument,
  generateDocumentAsync,
  OpenApiDefinitionError,
  OpenApiError,
  PackageAssets,
  renderShell,
  toYaml,
  type AssetPackage,
  type OpenApiDocument,
} from "../index.ts";
import {
  collectRefs,
  danglingRefs,
  reachableComponents,
  resolveJsonPointer,
  rewriteRefs,
} from "../src/generate/refs.ts";
import { normalizeSchema, SchemaStore, titledAs } from "../src/generate/schemas.ts";
import { pathParamNames, pathTemplate } from "../src/generate/operations.ts";
import { Warnings } from "../src/generate/warnings.ts";
import { apiDocOf, securityFor } from "../src/metadata.ts";
import { resolveRendererAssets } from "../src/renderers/assets.ts";
import { ScalarRenderer, renderScalarOptions } from "../src/renderers/scalar/index.ts";
import { SwaggerRenderer, renderSwaggerOptions } from "../src/renderers/swagger/index.ts";

const schemaWith = (json: JsonSchema): StandardSchemaV1 => ({
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (value) => ({ value }),
    jsonSchema: { input: () => json, output: () => json },
  },
});

describe("YAML 1.2 serializer fixes and edge cases", () => {
  test("quotes reserved indicators, trailing colons, special floats, numeric bases and doc markers", () => {
    const tricky = {
      scopedPkg: "@sunxjs/openapi",
      backtick: "`code`",
      schemeColon: "http:",
      trailingColon: "foo:",
      colonSpace: "a: b",
      infs: [".inf", ".Inf", ".INF", "+.inf", "-.inf"],
      nans: [".nan", ".NaN", ".NAN", "+.nan", "-.nan"],
      bases: ["0x10", "0XFF", "0o755", "0O10", "0b101", "+0x1a", "-0o7"],
      trailingDotFloats: ["12.", "12.e1", "12.E-2", ".5", "-.5"],
      docMarkers: ["---", "..."],
      safeEmail: "user@example.com",
      safeUrl: "http://example.com/a:b",
      onlyUndefined: { a: undefined, b: undefined },
    };

    const yaml = toYaml(tricky);
    expect(yaml).toContain('scopedPkg: "@sunxjs/openapi"');
    expect(yaml).toContain('backtick: "`code`"');
    expect(yaml).toContain('schemeColon: "http:"');
    expect(yaml).toContain('trailingColon: "foo:"');
    expect(yaml).toContain("onlyUndefined: {}");

    const parsed = Bun.YAML.parse(yaml) as Record<string, unknown>;
    expect(parsed).toEqual({
      ...tricky,
      onlyUndefined: {},
    });
  });

  test("round-trips top-level document marker strings safely", () => {
    expect(Bun.YAML.parse(toYaml("---"))).toBe("---");
    expect(Bun.YAML.parse(toYaml("..."))).toBe("...");
    expect(Bun.YAML.parse(toYaml("@sunxjs/openapi"))).toBe("@sunxjs/openapi");
    expect(Bun.YAML.parse(toYaml(".inf"))).toBe(".inf");
    expect(Bun.YAML.parse(toYaml(".NaN"))).toBe(".NaN");
  });

  test("handles non-finite numbers, bigint/symbol values and large specs without stack overflow", () => {
    expect(
      toYaml({ a: Number.NaN, b: Number.POSITIVE_INFINITY, c: Number.NEGATIVE_INFINITY }),
    ).toBe("a: null\nb: null\nc: null\n");
    expect(toYaml({ big: 42n })).toBe('big: "42"\n');

    const bigList = Array.from({ length: 5000 }, (_, i) => ({
      id: i,
      path: `/items/${i}`,
      nested: [i, i + 1],
    }));
    const yaml = toYaml({ items: bigList });
    expect(yaml).toContain("id: 4999");
    expect(yaml.endsWith("\n")).toBe(true);
  });
});

describe("renderShell XSS and CSS hardening", () => {
  const doc: OpenApiDocument = {
    openapi: "3.1.0",
    info: { title: "Demo", version: "1.0.0" },
    tags: [],
    paths: {},
    components: { schemas: {} },
  };

  test("neutralizes </style breakout in parts.css case-insensitively", () => {
    const html = renderShell(doc, {
      mountId: "app",
      scripts: ["/app.js"],
      boot: "",
      jsonHref: "/openapi.json",
      css: "body{color:red}</style><script>alert(1)</script></STYLE></StYlE>",
    });

    expect(html).not.toMatch(/<\/style><script>/i);
    expect(html).toContain("<\\/style>");
    expect(html).toContain("<\\/STYLE>");
    expect(html).toContain("<\\/StYlE>");
    // 整个页面只能存在一个真正的 </style> 闭合标签
    expect(html.match(/<\/style>/gi)).toHaveLength(1);
  });

  test("escapes malicious and special mountId values in CSS selectors and HTML attributes", () => {
    const html = renderShell(doc, {
      mountId: "app</style><script>alert(1)</script>",
      scripts: ["/app.js"],
      boot: "",
      jsonHref: "/openapi.json",
    });

    expect(html.match(/<\/style>/gi)).toHaveLength(1);
    expect(html).not.toContain("#app</style>");
    expect(html).toContain('id="app&lt;/style&gt;&lt;script&gt;alert(1)&lt;/script&gt;"');

    // 单连字符、前导数字与含点 id 均被转义为合法 CSS 标识符
    const dashHtml = renderShell(doc, {
      mountId: "-",
      scripts: [],
      boot: "",
      jsonHref: "/openapi.json",
      icon: "/fav.ico",
    });
    expect(dashHtml).toContain("#\\-:empty::after");
    expect(dashHtml).toContain('href="/fav.ico"');

    const digitHtml = renderShell(doc, {
      mountId: "1app",
      scripts: [],
      boot: "",
      jsonHref: "/openapi.json",
    });
    expect(digitHtml).toContain("#\\31 app:empty::after");
  });
});

describe("PackageAssets cache isolation and path traversal protection", () => {
  test("keys cache by name + directory so distinct subdirectories do not collide", async () => {
    PackageAssets.reset();
    const rootPkg: AssetPackage = {
      name: "@sunxjs/core",
      files: { "index.ts": "text/plain; charset=utf-8" },
    };
    const subPkg: AssetPackage = {
      name: "@sunxjs/core",
      directory: "src",
      files: { "index.ts": "text/plain; charset=utf-8" },
    };

    const rootAssets = await PackageAssets.resolve(rootPkg);
    const subAssets = await PackageAssets.resolve(subPkg);

    expect(rootAssets.directory).not.toBe(subAssets.directory);
    expect(subAssets.directory.endsWith("src")).toBe(true);
    expect(rootAssets.href("/docs/", "index.ts")).toBe(
      `/docs/index.ts?v=${encodeURIComponent(rootAssets.version)}`,
    );
    PackageAssets.reset();
  });

  test("rejects traversal and absolute paths in pathOf() and pkg.directory", async () => {
    PackageAssets.reset();
    const pkg: AssetPackage = {
      name: "@sunxjs/core",
      files: { "index.ts": "text/plain; charset=utf-8" },
    };
    const assets = await PackageAssets.resolve(pkg);

    for (const badName of [
      "",
      ".",
      "../package.json",
      "src/../../package.json",
      "/etc/passwd",
      "\\windows\\win.ini",
      "C:\\Windows\\win.ini",
      "index.ts\0.png",
    ]) {
      expect(() => assets.pathOf(badName)).toThrow(OpenApiError);
    }

    for (const badDir of ["../http", "/tmp", "C:\\temp", "src/../../http", ""]) {
      await expect(
        PackageAssets.resolve({
          name: "@sunxjs/core",
          directory: badDir,
          files: { "index.ts": "text/plain; charset=utf-8" },
        }),
      ).rejects.toThrow(OpenApiError);
    }
    PackageAssets.reset();
  });
});

describe("decorators and metadata fixes", () => {
  test("@ApiDoc({ deprecated: false }) overrides class-level deprecated: true and supports stacking", () => {
    @ApiDoc({ deprecated: true, tags: ["Items"] })
    @ApiDoc({ description: "Class description" })
    @ApiResponse({ 500: { description: "Internal error" } })
    @ApiResponse({ 429: { description: "Rate limited" } })
    @Controller("/items")
    class StackedController {
      @ApiDoc({ deprecated: false, summary: "Active endpoint" })
      @ApiDoc({ summary: "Overridden lower summary", description: "Active details" })
      @ApiResponse({ 200: { description: "OK", schema: { type: "string" } } })
      @ApiResponse({ 404: { description: "Missing" } })
      @Get("/active")
      active() {
        return null;
      }

      @ApiDoc({ summary: undefined, description: "Still deprecated" })
      @Get("/legacy")
      legacy() {
        return null;
      }
    }

    const { document } = generateDocument({
      title: "API",
      version: "1",
      controllers: [StackedController],
    });

    const active = document.paths["/items/active"]?.get;
    expect(active?.deprecated).toBeUndefined();
    expect(active?.summary).toBe("Active endpoint");
    expect(active?.description).toBe("Active details");
    expect(active?.tags).toEqual(["Items"]);
    expect(active?.responses["200"]?.description).toBe("OK");
    expect(active?.responses["404"]?.description).toBe("Missing");
    expect(active?.responses["429"]?.description).toBe("Rate limited");
    expect(active?.responses["500"]?.description).toBe("Internal error");

    const legacy = document.paths["/items/legacy"]?.get;
    expect(legacy?.deprecated).toBe(true);
    expect(legacy?.description).toBe("Still deprecated");
  });

  test("ignores malformed metadata records safely", () => {
    const map = new Map();
    expect(apiDocOf(undefined, Symbol("x") as never)).toEqual({});
    expect(apiDocOf(map, Symbol("x") as never)).toEqual({});

    const fakeRoute = {
      metadata: new Map([[Symbol("other"), "x"]]),
    };
    expect(securityFor(fakeRoute as never)).toBeUndefined();

    // 验证 @ApiDoc(non-object) 不会崩溃
    @ApiDoc(null as never)
    @Controller("/noop")
    class NoopController {
      @Get("/")
      index() {
        return null;
      }
    }
    const { document } = generateDocument({
      title: "API",
      version: "1",
      controllers: [NoopController],
    });
    expect(document.paths["/noop"]?.get?.tags).toEqual(["Noop"]);
  });
});

describe("function-typed Standard Schema (ArkType) and strict response validation", () => {
  test("accepts callable function-typed Standard Schema and SchemaAdapter in @ApiResponse", () => {
    // 模拟 ArkType 形态：Schema 本身是函数并挂有 "~standard" 属性
    const arkUser = Object.assign(() => ({}), {
      "~standard": {
        version: 1 as const,
        vendor: "arktype",
        validate: (value: unknown) => ({ value }),
        jsonSchema: {
          input: () => ({ type: "object", properties: { id: { type: "string" } } }),
          output: () => ({
            $id: "ArkUser",
            type: "object",
            properties: { id: { type: "string" } },
            required: ["id"],
          }),
        },
      },
    });

    const fnAdapter = Object.assign(() => ({}), {
      "~sunx.schema": "adapter" as const,
      validate: (value: unknown) => ({ value }),
      jsonSchema: { type: "object", properties: { ok: { type: "boolean" } } } satisfies JsonSchema,
    });

    const throwingStandard: StandardSchemaV1 = {
      "~standard": {
        version: 1,
        vendor: "broken-vendor",
        validate: (value) => ({ value }),
        jsonSchema: {
          input: () => ({ type: "string" }),
          output: () => {
            throw new Error("cannot serialize transform");
          },
        },
      },
    };

    const nonObjectStandard: StandardSchemaV1 = {
      "~standard": {
        version: 1,
        vendor: "weird-vendor",
        validate: (value) => ({ value }),
        jsonSchema: {
          input: () => ({ type: "string" }),
          output: () => null as unknown as JsonSchema,
        },
      },
    };

    const validAdapter = createSchemaAdapter((value) => ({ value }), {
      jsonSchema: { type: "integer" },
    });

    @Controller("/ark")
    class ArkController {
      @ApiResponse({
        200: { description: "Ark user", schema: arkUser as unknown as StandardSchemaV1 },
      })
      @Get("/user")
      user() {
        return null;
      }

      @ApiResponse({ 200: { description: "Fn adapter", schema: fnAdapter as never } })
      @Get("/adapter")
      adapter() {
        return null;
      }

      @ApiResponse({ 200: { description: "Valid adapter", schema: validAdapter } })
      @Get("/count")
      count() {
        return null;
      }

      @ApiResponse({ 200: { description: "Throws", schema: throwingStandard } })
      @Get("/throws")
      throws() {
        return null;
      }

      @ApiResponse({ 200: { description: "Non-object", schema: nonObjectStandard } })
      @Get("/non-object")
      nonObject() {
        return null;
      }
    }

    const { document, warnings } = generateDocument({
      title: "Ark API",
      version: "1",
      controllers: [ArkController],
    });

    expect(
      document.paths["/ark/user"]?.get?.responses["200"]?.content?.["application/json"]?.schema,
    ).toEqual({ $ref: "#/components/schemas/ArkUser" });
    expect(document.components.schemas["ArkUser"]).toMatchObject({
      title: "ArkUser",
      required: ["id"],
    });
    expect(
      document.paths["/ark/adapter"]?.get?.responses["200"]?.content?.["application/json"]?.schema,
    ).toEqual({ type: "object", properties: { ok: { type: "boolean" } } });
    expect(
      document.paths["/ark/count"]?.get?.responses["200"]?.content?.["application/json"]?.schema,
    ).toEqual({ type: "integer" });
    expect(warnings.some((w) => w.includes("cannot serialize transform"))).toBe(true);
    expect(
      warnings.some((w) => w.includes('vendor "weird-vendor" returned a non-object JSON Schema')),
    ).toBe(true);
  });

  test("strictly rejects non-3-digit numeric status keys like 200.0, 0xC8, 2e2 and padded strings", () => {
    for (const badStatus of ["200.0", "0xC8", "2e2", " 200 ", "600", "099", "abc"]) {
      @Controller("/bad")
      class BadStatusCtrl {
        @ApiResponse({ [badStatus]: { description: "Bad" } })
        @Get("/")
        index() {
          return null;
        }
      }
      expect(() =>
        generateDocument({ title: "API", version: "1", controllers: [BadStatusCtrl] }),
      ).toThrow(/between 100 and 599/);
    }
  });
});

describe("refs, schemas, cycles and pruner fixes", () => {
  test("merges coexisting $defs and definitions and disambiguates sanitized collisions", () => {
    const warnings = new Warnings();
    const store = new SchemaStore(warnings);
    const raw: JsonSchema = {
      type: "object",
      properties: {
        a: { $ref: "#/$defs/Bad%20Name" },
        b: { $ref: "#/$defs/Bad_Name" },
        c: { $ref: "#/$defs/User/properties/address" },
        d: { $ref: "#/definitions/Order" },
        e: { $ref: "#/definitions/User" },
        f: { $ref: "#/$defs/a~1b" },
        g: { $ref: "#/$defs/Never" },
      },
      $defs: {
        "Bad Name": { type: "string" },
        Bad_Name: { type: "number" },
        "a/b": { type: "boolean" },
        User: {
          type: "object",
          properties: { address: { type: "string" } },
        },
        Never: false as unknown as JsonSchema,
      },
      definitions: {
        Order: { type: "object", properties: { total: { type: "number" } } },
        User: { type: "object", properties: { legacy: { type: "boolean" } } },
      },
    };

    const result = normalizeSchema(raw, {
      store,
      warnings,
      fallbackName: "Root",
      componentize: true,
    });

    const props = result.schema["properties"] as Record<string, Record<string, string>>;
    expect(props["b"]).toEqual({ $ref: "#/components/schemas/Bad_Name" });
    expect(props["a"]).toEqual({ $ref: "#/components/schemas/Bad_Name_2" });
    expect(props["c"]).toEqual({ $ref: "#/components/schemas/User/properties/address" });
    expect(props["d"]).toEqual({ $ref: "#/components/schemas/Order" });
    expect(props["e"]).toEqual({ $ref: "#/components/schemas/User_2" });
    expect(props["f"]).toEqual({ $ref: "#/components/schemas/a_b" });
    expect(props["g"]).toEqual({ $ref: "#/components/schemas/Never" });

    // 布尔 Schema 保持原值，不被 titledAs 破坏为对象
    expect(store.get("Never")).toBe(false as unknown as JsonSchema);
    expect(titledAs("Always", true as unknown as JsonSchema)).toBe(true as unknown as JsonSchema);
    expect(titledAs("Never", false as unknown as JsonSchema)).toBe(false as unknown as JsonSchema);
    expect(warnings.items.some((w) => w.includes('"Bad Name"') && w.includes('"Bad_Name_2"'))).toBe(
      true,
    );
    expect(warnings.items.some((w) => w.includes("both $defs and definitions"))).toBe(true);
  });

  test("rewrites $ref '#' inside $defs when root is hoisted under fallbackName without $id", () => {
    const warnings = new Warnings();
    const store = new SchemaStore(warnings);
    const raw: JsonSchema = {
      type: "object",
      properties: {
        child: { $ref: "#/$defs/Node" },
      },
      $defs: {
        Node: {
          type: "object",
          properties: {
            root: { $ref: "#" },
          },
        },
      },
    };

    const result = normalizeSchema(raw, {
      store,
      warnings,
      fallbackName: "TreeBody",
      componentize: true,
    });

    expect(result.schema).toEqual({ $ref: "#/components/schemas/TreeBody" });
    expect(store.get("TreeBody")).toMatchObject({
      title: "TreeBody",
      properties: { child: { $ref: "#/components/schemas/Node" } },
    });
    expect(store.get("Node")).toMatchObject({
      title: "Node",
      properties: { root: { $ref: "#/components/schemas/TreeBody" } },
    });
    expect(JSON.stringify(store.snapshot())).not.toContain('"$ref":"#"');

    // 裸 { $ref: "#" } 同样正确提升/标环
    const bareBody = normalizeSchema(
      { $ref: "#" },
      {
        store,
        warnings,
        fallbackName: "BareSelf",
        componentize: true,
      },
    );
    expect(bareBody.schema).toEqual({ $ref: "#/components/schemas/BareSelf" });

    const bareQuery = normalizeSchema(
      { $ref: "#" },
      {
        store,
        warnings,
        fallbackName: "BareQuery",
        componentize: false,
      },
    );
    expect(bareQuery.cyclic).toBe(true);
  });

  test("detects multi-hop mutual cycles (A -> B -> A) and indirect # cycles on parameter schemas", () => {
    const mutualCycle: JsonSchema = {
      $ref: "#/$defs/A",
      $defs: {
        A: { type: "object", properties: { b: { $ref: "#/$defs/B" } } },
        B: { type: "object", properties: { a: { $ref: "#/$defs/A" } } },
      },
    };
    const indirectRootCycle: JsonSchema = {
      type: "object",
      properties: { b: { $ref: "#/$defs/B" } },
      $defs: {
        B: { type: "object", properties: { back: { $ref: "#" } } },
      },
    };
    const aliasChain: JsonSchema = {
      $ref: "#/$defs/Alias",
      $defs: {
        Alias: { $ref: "#/$defs/Target" },
        Target: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
      },
    };
    const bareLoop: JsonSchema = {
      $ref: "#/$defs/LoopA",
      $defs: {
        LoopA: { $ref: "#/$defs/LoopB" },
        LoopB: { $ref: "#/$defs/LoopA" },
      },
    };
    const subPointerQuery: JsonSchema = {
      $ref: "#/$defs/Container/properties/query",
      $defs: {
        Container: {
          type: "object",
          properties: {
            query: {
              type: "object",
              properties: { page: { type: "integer" } },
              required: ["page"],
            },
          },
        },
      },
    };

    @Controller("/cycles")
    class CyclesController {
      @Get("/mutual", { query: schemaWith(mutualCycle) })
      mutual() {
        return null;
      }

      @Get("/indirect", { query: schemaWith(indirectRootCycle) })
      indirect() {
        return null;
      }

      @Get("/alias", { query: schemaWith(aliasChain) })
      alias() {
        return null;
      }

      @Get("/bare-loop", { query: schemaWith(bareLoop) })
      bareLoop() {
        return null;
      }

      @Get("/sub-pointer", { query: schemaWith(subPointerQuery) })
      subPointer() {
        return null;
      }

      @Get("/unresolved-query", { query: schemaWith({ $ref: "#/components/schemas/Nope" }) })
      unresolvedQuery() {
        return null;
      }

      @Get("/missing-headers", {
        headers: {
          "~standard": { version: 1, vendor: "opaque", validate: (v: unknown) => ({ value: v }) },
        },
      })
      missingHeaders() {
        return null;
      }
    }

    const { document, warnings } = generateDocument({
      title: "Cycles",
      version: "1",
      controllers: [CyclesController],
    });

    expect(document.paths["/cycles/mutual"]?.get?.parameters).toBeUndefined();
    expect(document.paths["/cycles/indirect"]?.get?.parameters).toBeUndefined();
    expect(document.paths["/cycles/bare-loop"]?.get?.parameters).toBeUndefined();
    expect(document.paths["/cycles/unresolved-query"]?.get?.parameters).toBeUndefined();
    expect(document.paths["/cycles/alias"]?.get?.parameters).toEqual([
      { name: "q", in: "query", required: true, schema: { type: "string" } },
    ]);
    expect(document.paths["/cycles/sub-pointer"]?.get?.parameters).toEqual([
      { name: "page", in: "query", required: true, schema: { type: "integer" } },
    ]);
    expect(
      warnings.some((w) => w.includes("CyclesController_mutual: query schema is cyclic")),
    ).toBe(true);
    expect(
      warnings.some((w) => w.includes("CyclesController_indirect: query schema is cyclic")),
    ).toBe(true);
    expect(
      warnings.some((w) => w.includes("CyclesController_bareLoop: query schema is cyclic")),
    ).toBe(true);
    expect(
      warnings.some((w) => w.includes("CyclesController_unresolvedQuery: query schema is a $ref")),
    ).toBe(true);
    expect(warnings.some((w) => w.includes("headers is declared"))).toBe(true);
  });

  test("guards cyclic JS objects and skips literal data keywords in rewriteRefs/collectRefs", () => {
    const cyclic: Record<string, unknown> = { $ref: "#/$defs/A" };
    cyclic["self"] = cyclic;
    const cyclicArr: unknown[] = [];
    cyclicArr.push(cyclicArr);
    cyclic["arr"] = cyclicArr;

    const refs = collectRefs(cyclic);
    expect([...refs]).toEqual(["#/$defs/A"]);

    const rewritten = rewriteRefs(cyclic, (r) =>
      r.replace("#/$defs/", "#/components/schemas/"),
    ) as Record<string, unknown>;
    expect(rewritten["$ref"]).toBe("#/components/schemas/A");
    expect(rewritten["self"]).toBe(rewritten);

    // 字面量 example/examples/default/const/enum 中的 $ref 不改写也不收集；
    // 但 properties 中恰好名为 default/example 的属性 Schema 必须正常改写和收集。
    const withLiterals: JsonSchema = {
      type: "object",
      default: { $ref: "#/$defs/LiteralDefault" },
      example: { $ref: "#/literal/example" },
      examples: [{ $ref: "#/literal/examples" }],
      const: { $ref: "#/literal/const" },
      enum: [{ $ref: "#/literal/enum" }],
      properties: {
        default: { $ref: "#/$defs/RealDefault" },
        example: { $ref: "#/$defs/RealExample" },
      },
    };

    const collected = collectRefs(withLiterals);
    expect([...collected].sort()).toEqual(["#/$defs/RealDefault", "#/$defs/RealExample"]);

    const mapped = rewriteRefs(withLiterals, (r) =>
      r.replace("#/$defs/", "#/components/schemas/"),
    ) as Record<string, unknown>;
    expect(mapped["default"]).toEqual({ $ref: "#/$defs/LiteralDefault" });
    expect(mapped["example"]).toEqual({ $ref: "#/literal/example" });
    expect((mapped["properties"] as Record<string, unknown>)["default"]).toEqual({
      $ref: "#/components/schemas/RealDefault",
    });
    expect((mapped["properties"] as Record<string, unknown>)["example"]).toEqual({
      $ref: "#/components/schemas/RealExample",
    });
  });

  test("danglingRefs accepts valid sub-pointers and non-schema components while flagging broken refs", () => {
    const doc = {
      openapi: "3.1.0" as const,
      info: { title: "Refs", version: "1" },
      tags: [],
      paths: {
        "/ok": {
          get: {
            operationId: "ok",
            responses: {
              "200": {
                description: "OK",
                content: {
                  "application/json": {
                    schema: { $ref: "#/components/schemas/User/properties/id" },
                  },
                },
              },
              "404": { $ref: "#/components/responses/NotFound" } as never,
            },
          },
        },
        "/broken": {
          get: {
            operationId: "broken",
            responses: {
              "200": {
                description: "Bad",
                content: {
                  "application/json": {
                    schema: {
                      anyOf: [
                        { $ref: "#/components/schemas/User/properties/missing" },
                        { $ref: "https://example.com/ext.json" },
                        { $ref: "#" },
                        { $ref: "#/components/schemas/Union/anyOf/0" },
                        { $ref: "#/components/schemas/Union/anyOf/9" },
                        { $ref: "#/components/schemas/Union/anyOf/notNum" },
                      ],
                    },
                  },
                },
              },
            },
          },
        },
      },
      components: {
        schemas: {
          User: { type: "object", properties: { id: { type: "string" } } },
          Union: { anyOf: [{ type: "string" }] },
        },
        responses: {
          NotFound: { description: "Not Found" },
        },
      },
    } as unknown as OpenApiDocument;

    expect(danglingRefs(doc)).toEqual([
      "#",
      "#/components/schemas/Union/anyOf/9",
      "#/components/schemas/Union/anyOf/notNum",
      "#/components/schemas/User/properties/missing",
      "https://example.com/ext.json",
    ]);

    // 非法百分号编码不会抛异常
    expect(resolveJsonPointer(doc, "#/components/schemas/100%")).toEqual({ found: false });
    expect(resolveJsonPointer(doc, "#/components/schemas/__proto__")).toEqual({ found: false });
  });

  test("reachableComponents keeps generated schemas referenced by retained contributed schemas", () => {
    const querySchema: JsonSchema = {
      $ref: "#/$defs/QueryContainer",
      $defs: {
        QueryContainer: {
          type: "object",
          properties: { q: { type: "string" } },
        },
        HelperOnlyForContrib: {
          type: "object",
          properties: { code: { type: "string" } },
        },
      },
    };

    @Controller("/seed")
    class SeedController {
      @Get("/", { query: schemaWith(querySchema) })
      list() {
        return null;
      }
    }

    const { document, warnings } = generateDocument({
      title: "Pruner",
      version: "1",
      controllers: [SeedController],
      contribute: [
        {
          schemas: {
            ContributedWrapper: {
              type: "object",
              properties: {
                helper: { $ref: "#/components/schemas/HelperOnlyForContrib/properties/code" },
              },
            },
            BooleanContributed: false as unknown as JsonSchema,
          },
        },
      ],
    });

    // QueryContainer 仍被裁剪，但被外部贡献 Schema 引用的 HelperOnlyForContrib 被保留！
    expect(document.components.schemas["QueryContainer"]).toBeUndefined();
    expect(document.components.schemas["HelperOnlyForContrib"]).toBeDefined();
    expect(document.components.schemas["ContributedWrapper"]).toBeDefined();
    expect(document.components.schemas["BooleanContributed"]).toBe(false as unknown as JsonSchema);
    expect(warnings).toEqual([]);

    // 直接验证 reachableComponents 的 retainedSeeds 参数
    const reached = reachableComponents(
      { paths: {}, components: { schemas: {} } },
      { A: { $ref: "#/components/schemas/B" }, B: { type: "string" }, C: { type: "number" } },
      ["A"],
    );
    expect([...reached].sort()).toEqual(["A", "B"]);
  });
});

describe("OpenAPI path templates, collisions, contributors and DX improvements", () => {
  test("deduplicates wildcards and duplicate path params and avoids empty {} on /:", () => {
    expect(pathTemplate("/files/:wildcard/*")).toBe("/files/{wildcard}/{wildcard_2}");
    expect(pathParamNames("/files/:wildcard/*")).toEqual(["wildcard", "wildcard_2"]);

    expect(pathTemplate("/files/*/:wildcard")).toBe("/files/{wildcard_2}/{wildcard}");
    expect(pathParamNames("/files/*/:wildcard")).toEqual(["wildcard_2", "wildcard"]);

    expect(pathTemplate("/files/*/*")).toBe("/files/{wildcard}/{wildcard_2}");
    expect(pathParamNames("/files/*/*")).toEqual(["wildcard", "wildcard_2"]);

    expect(pathTemplate("/a/:id/b/:id")).toBe("/a/{id}/b/{id_2}");
    expect(pathParamNames("/a/:id/b/:id")).toEqual(["id", "id_2"]);

    expect(pathTemplate("/items/:")).toBe("/items/:");
    expect(pathParamNames("/items/:")).toEqual([]);
  });

  test("rejects equivalent templated paths for same and different HTTP methods", () => {
    @Controller("/users")
    class FirstUserCtrl {
      @Get("/:id")
      byId() {
        return null;
      }
    }
    @Controller("/users")
    class SecondUserCtrl {
      @Get("/:userId")
      byUserId() {
        return null;
      }
    }

    expect(() =>
      generateDocument({
        title: "API",
        version: "1",
        controllers: [FirstUserCtrl, SecondUserCtrl],
      }),
    ).toThrow(OpenApiDefinitionError);

    @Controller("/orders")
    class OrderGetCtrl {
      @Get("/:id")
      getOne() {
        return null;
      }
    }
    @Controller("/orders")
    class OrderPostCtrl {
      @Post("/:orderId")
      updateOne() {
        return null;
      }
    }

    expect(() =>
      generateDocument({ title: "API", version: "1", controllers: [OrderGetCtrl, OrderPostCtrl] }),
    ).toThrow(/Path template collision/);
  });

  test("checks contributed operationId uniqueness, tags, security refs and canonical path collisions", async () => {
    @Controller("/users")
    class UsersCtrl {
      @Get("/:id")
      find() {
        return null;
      }
    }

    // 1. 贡献操作引用未定义的 security scheme -> 抛出 OpenApiDefinitionError
    expect(() =>
      generateDocument({
        title: "API",
        version: "1",
        controllers: [UsersCtrl],
        contribute: [
          {
            paths: {
              "/auth": {
                post: {
                  operationId: "authLogin",
                  security: [{ missingScheme: [] }],
                  responses: { "200": { description: "OK" } },
                },
              },
            },
          },
        ],
      }),
    ).toThrow(/references security scheme "missingScheme"/);

    // 2. 贡献操作 tags、operationId 冲突、等价路径冲突、非法容器与异步异常
    const { document, warnings } = await generateDocumentAsync({
      title: "API",
      version: "1",
      controllers: [UsersCtrl],
      securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
      contribute: [
        async () => {
          throw new Error("async boom");
        },
        {
          schemas: "bad" as never,
          tags: "bad" as never,
          securitySchemes: "bad" as never,
        },
        {
          paths: {
            "/users/{userId}": {
              get: { operationId: "dupPath", responses: { "200": { description: "OK" } } },
            },
            "/auth": {
              post: {
                operationId: "UsersCtrl_find",
                tags: ["AuthOnlyTag"],
                security: [{ bearer: [] }],
                responses: { "200": { description: "OK" } },
              },
            },
          },
          schemas: { Dup: { type: "string" } },
          tags: [{ name: "Merged", description: "First desc" }],
          securitySchemes: { ext: { type: "apiKey", name: "x-k", in: "header" } },
        },
        {
          schemas: { Dup: { type: "number" } },
          tags: [{ name: "Merged", description: "Second desc", parent: "Root" }],
          securitySchemes: { ext: { type: "apiKey", name: "x-other", in: "query" } },
        },
      ],
    });

    expect(document.paths["/users/{userId}"]).toBeUndefined();
    expect(document.tags.some((t) => t.name === "AuthOnlyTag")).toBe(true);
    expect(document.tags.find((t) => t.name === "Merged")).toEqual({
      name: "Merged",
      description: "First desc",
    });
    expect(warnings.some((w) => w.includes("async boom"))).toBe(true);
    expect(warnings.some((w) => w.includes('described "/users/{userId}"'))).toBe(true);
    expect(warnings.some((w) => w.includes('reused operationId "UsersCtrl_find"'))).toBe(true);
    expect(warnings.some((w) => w.includes("invalid schemas"))).toBe(true);
    expect(warnings.some((w) => w.includes("invalid tags"))).toBe(true);
    expect(warnings.some((w) => w.includes("invalid securitySchemes"))).toBe(true);
    expect(warnings.some((w) => w.includes('redefined schema "Dup"'))).toBe(true);
    expect(warnings.some((w) => w.includes('redefined security scheme "ext"'))).toBe(true);
  });

  test("supports modules and bare controller classes in generateDocument and generateDocumentAsync", async () => {
    @Controller("/books")
    class BooksController {
      @Get("/")
      list() {
        return [];
      }
    }
    @Module({ providers: [BooksController] })
    class BooksModule {}

    const syncDoc = generateDocument({
      title: "Books",
      version: "1",
      controllers: [BooksController],
      modules: [BooksModule],
    });
    // 同时传 bare class 与同模块不会触发路由重复冲突
    expect(Object.keys(syncDoc.document.paths)).toEqual(["/books"]);

    const asyncDoc = await generateDocumentAsync({
      title: "Books",
      version: "1",
      modules: [defineModule({ name: "Books", providers: [BooksController] })],
    });
    expect(Object.keys(asyncDoc.document.paths)).toEqual(["/books"]);
  });

  test("deduplicates operationIds when two controllers share the same class name", () => {
    const makeController = (prefix: string) => {
      @Controller(prefix)
      class SharedNameController {
        @Get("/")
        index() {
          return null;
        }
      }
      return SharedNameController;
    };

    const { document, warnings } = generateDocument({
      title: "DupOpId",
      version: "1",
      controllers: [makeController("/a"), makeController("/b")],
    });
    expect(document.paths["/a"]?.get?.operationId).toBe("SharedNameController_index");
    expect(document.paths["/b"]?.get?.operationId).toBe("SharedNameController_index_2");
    expect(
      warnings.some((w) => w.includes('duplicate operationId "SharedNameController_index"')),
    ).toBe(true);
  });
});

describe("renderer options recursive validation and asset helpers", () => {
  test("recursively rejects functions and circular references in Scalar and Swagger extra options", () => {
    expect(() => renderScalarOptions({ extra: { nested: { cb: () => {} } } })).toThrow(
      /ScalarRenderer option "nested\.cb" must be JSON-serializable/,
    );
    expect(() => renderScalarOptions({ extra: { hooks: [1, () => {}] } })).toThrow(
      /ScalarRenderer option "hooks\[1\]" must be JSON-serializable/,
    );

    expect(() => renderSwaggerOptions({ extra: { nested: { fn: () => {} } } })).toThrow(
      /SwaggerRenderer option "nested\.fn" must be JSON-serializable; functions are not supported\./,
    );
    expect(() => renderSwaggerOptions({ extra: { hooks: [() => {}] } })).toThrow(
      /SwaggerRenderer option "hooks\[0\]" must be JSON-serializable/,
    );

    const circular: Record<string, unknown> = {};
    circular["self"] = circular;
    expect(() => renderScalarOptions({ extra: { loop: circular } })).toThrow(/circular references/);

    // 显式 undefined 键被安全剔除
    expect(renderScalarOptions({ theme: undefined })).toBe('{"withDefaultFonts":false}');
    expect(renderSwaggerOptions({ filter: undefined })).not.toContain("filter");
  });

  test("resolves package renderer assets without favicon and handles renderer favicon: false", async () => {
    PackageAssets.reset();
    const resolved = await resolveRendererAssets(
      "package",
      { name: "@sunxjs/core", files: { "index.ts": "text/plain; charset=utf-8" } },
      { scripts: [], styles: [] },
      "/docs",
      { scripts: ["index.ts"] },
    );
    expect(resolved.favicon).toBeUndefined();
    expect(resolved.styles).toEqual([]);

    const doc: OpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Demo", version: "1" },
      tags: [],
      paths: {},
      components: { schemas: {} },
    };
    const scalarHtml = await new ScalarRenderer({ assets: "cdn", favicon: false }).page(doc, {
      jsonHref: "/openapi.json",
      mountedAt: "/docs",
      warnings: [],
    });
    expect(scalarHtml).not.toContain('rel="icon"');

    const swaggerHtml = await new SwaggerRenderer({ assets: "cdn", favicon: false }).page(doc, {
      jsonHref: "/openapi.json",
      mountedAt: "/docs",
      warnings: [],
    });
    expect(swaggerHtml).not.toContain('rel="icon"');
    // package 模式资产未知名称在解析依赖前即返回 404
    expect((await new ScalarRenderer().asset("not-in-allowlist.js")).status).toBe(404);
    expect((await new SwaggerRenderer().asset("not-in-allowlist.js")).status).toBe(404);
    expect(embedJson({ ok: true })).toBe('{"ok":true}');
    PackageAssets.reset();
  });
});
