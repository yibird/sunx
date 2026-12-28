import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { generateDocument, generateTypeScriptClient, type OpenApiDocument } from "../index.ts";
import { run } from "../src/cli.ts";
import { defineModule } from "@sunxjs/core";
import { createSchemaAdapter, defineController, HttpFactory, HttpModule } from "@sunxjs/http";

const sampleDoc: OpenApiDocument = {
  openapi: "3.1.0",
  info: { title: "Demo API", version: "1.0.0" },
  tags: [],
  paths: {
    "/items/{id}": {
      get: {
        operationId: "getItem",
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string" } },
          { name: "verbose", in: "query", required: false, schema: { type: "boolean" } },
        ],
        responses: {
          "200": {
            description: "OK",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Item" },
              },
            },
          },
        },
      },
      delete: {
        operationId: "getItem", // intentional duplicate to verify suffixing
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          "204": { description: "No Content" },
        },
      },
    },
    "/items": {
      post: {
        operationId: "createItem",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["title"],
                properties: {
                  title: { type: "string" },
                  kind: { enum: ["a", "b"] },
                  version: { const: 1 },
                  meta: { type: "object", additionalProperties: { type: "string" } },
                  nullableNote: { type: ["string", "null"] },
                  unionField: { oneOf: [{ type: "string" }, { type: "number" }] },
                  anyField: { anyOf: [{ type: "boolean" }, { type: "null" }] },
                  allField: { allOf: [{ type: "object", properties: { x: { type: "number" } } }] },
                  tags: { type: "array", items: { type: "string" } },
                },
              },
            },
          },
        },
        responses: {
          "201": {
            description: "Created",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Item" },
              },
            },
          },
        },
      },
    },
  },
  components: {
    schemas: {
      Item: {
        type: "object",
        required: ["id", "title"],
        properties: {
          id: { type: "string" },
          title: { type: "string" },
        },
      },
    },
  },
};

test("generateTypeScriptClient handles complex JSON Schema constructs, duplicate opIds, and ApiClientError", async () => {
  const code = generateTypeScriptClient(sampleDoc, { tanstackQuery: true });
  expect(code).toContain("export type Item =");
  expect(code).toContain("async getItem(");
  expect(code).toContain("async getItem2(");
  expect(code).toContain('readonly kind?: "a" | "b";');
  expect(code).toContain("readonly version?: 1;");
  expect(code).toContain("readonly meta?: Record<string, string>;");
  expect(code).toContain("readonly nullableNote?: string | null;");
  expect(code).toContain("export function getItemQueryOptions(");
  expect(code).toContain("export function createItemMutationOptions(");

  const dir = mkdtempSync(join(tmpdir(), "sunx-openapi-sdk-"));
  const file = join(dir, "client.ts");
  try {
    await Bun.write(file, code);
    const mod = (await import(pathToFileURL(file).href)) as {
      ApiClientError: new (...args: never[]) => Error & { status: number };
      createApiClient: (opts: { baseUrl: string; fetch: (req: Request) => Promise<Response> }) => {
        getItem: (i: {
          params: { id: string };
          query?: { verbose?: boolean };
        }) => Promise<{ id: string; title: string }>;
        getItem2: (i: { params: { id: string } }) => Promise<unknown>;
        createItem: (i: {
          body: { title: string; tags?: string[] };
        }) => Promise<{ id: string; title: string }>;
      };
      getItemQueryOptions: (
        client: unknown,
        i: { params: { id: string } },
      ) => { queryKey: readonly unknown[] };
    };

    const client = mod.createApiClient({
      baseUrl: "http://sdk.test",
      fetch: async (req) => {
        const u = new URL(req.url);
        if (req.method === "GET" && u.pathname === "/items/a1") {
          expect(u.searchParams.get("verbose")).toBe("true");
          return Response.json({ id: "a1", title: "Alpha" });
        }
        if (req.method === "DELETE" && u.pathname === "/items/a1") {
          return new Response(null, { status: 204 });
        }
        if (req.method === "POST" && u.pathname === "/items") {
          const body = (await req.json()) as { title: string };
          return Response.json({ id: "a2", title: body.title }, { status: 201 });
        }
        return Response.json({ error: "missing" }, { status: 404 });
      },
    });

    expect(await client.getItem({ params: { id: "a1" }, query: { verbose: true } })).toEqual({
      id: "a1",
      title: "Alpha",
    });
    expect(await client.getItem2({ params: { id: "a1" } })).toBeUndefined();
    expect(await client.createItem({ body: { title: "Beta", tags: ["new"] } })).toEqual({
      id: "a2",
      title: "Beta",
    });
    await expect(client.getItem({ params: { id: "nope" } })).rejects.toBeInstanceOf(
      mod.ApiClientError,
    );
    expect(mod.getItemQueryOptions(client, { params: { id: "a1" } }).queryKey[0]).toBe("getItem");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("full pipeline: generateDocument -> generateTypeScriptClient -> app.inject()", async () => {
  const BooksCtrl = defineController({ name: "BooksCtrl", path: "/books" }, (r) => {
    r.get("/:id", ({ params }) =>
      params.id === "1"
        ? { id: "1", title: "Sunx Guide" }
        : new Response(JSON.stringify({ error: "not found" }), {
            status: 404,
            headers: { "content-type": "application/json" },
          }),
    );
    const createBookBody = createSchemaAdapter<{ title: string }>(
      (value) => {
        if (
          value &&
          typeof value === "object" &&
          typeof (value as { title?: unknown }).title === "string"
        ) {
          return { value: { title: (value as { title: string }).title } };
        }
        return { issues: [{ message: "title must be a string" }] };
      },
      {
        jsonSchema: {
          type: "object",
          required: ["title"],
          properties: { title: { type: "string" } },
        },
      },
    );
    r.post("/", { body: createBookBody }, ({ valid }) => ({
      id: "2",
      title: valid.body.title,
    }));
  });

  const { document } = generateDocument({
    title: "Books API",
    version: "1.0.0",
    controllers: [BooksCtrl],
  });
  const sdkCode = generateTypeScriptClient(document, { tanstackQuery: true });

  await using app = await HttpFactory.create(
    defineModule({
      name: "BooksMod",
      imports: [HttpModule.forRoot({ logRoutes: false, banner: false, session: false })],
      providers: [BooksCtrl],
    }),
    { logger: false },
  );
  await app.bootstrap();

  const dir = mkdtempSync(join(tmpdir(), "sunx-openapi-e2e-"));
  const sdkPath = join(dir, "books-sdk.ts");
  try {
    await Bun.write(sdkPath, sdkCode);
    const mod = (await import(pathToFileURL(sdkPath).href)) as {
      createApiClient: (opts: {
        baseUrl: string;
        fetch: (req: Request) => Promise<Response>;
      }) => Record<string, (input?: unknown) => Promise<unknown>>;
    };
    const api = mod.createApiClient({
      baseUrl: "http://books.local",
      fetch: (req) => app.inject(req),
    });
    const getMethod = Object.keys(api).find((k) => k.toLowerCase().includes("get"))!;
    const postMethod = Object.keys(api).find((k) => k.toLowerCase().includes("post"))!;
    expect(await api[getMethod]!({ params: { id: "1" } })).toEqual({
      id: "1",
      title: "Sunx Guide",
    });
    expect(await api[postMethod]!({ body: { title: "New Book" } })).toEqual({
      id: "2",
      title: "New Book",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sunx-openapi CLI writes both OpenAPI JSON and TS SDK via --client --tanstack and validates missing value", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sunx-openapi-cli-"));
  const entry = join(dir, "openapi.config.ts");
  const outJson = join(dir, "openapi.json");
  const outClient = join(dir, "sdk.ts");
  const httpEntry = pathToFileURL(resolve(import.meta.dir, "../../http/dist/index.js")).href;
  try {
    await Bun.write(
      entry,
      `import { defineController } from "${httpEntry}";
const PingCtrl = defineController({ name: "PingCtrl", path: "/ping" }, (r) => {
  r.get("/", () => ({ ok: true }));
});
export const openapi = {
  title: "CLI Demo",
  version: "1.0.0",
  controllers: [PingCtrl],
};\n`,
    );
    expect(await run([entry, "--out", outJson, "--client", outClient, "--tanstack"])).toBe(0);
    expect(await Bun.file(outJson).exists()).toBe(true);
    const sdk = await Bun.file(outClient).text();
    expect(sdk).toContain("createApiClient");
    expect(sdk).toContain("TanStack Query");

    expect(await run([entry, "--client="])).toBe(1);
    expect(await run([entry, "--client"])).toBe(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("generated TypeScript SDK (with tanstackQuery) passes strict bun check and supports per-request headers", async () => {
  const mixedDoc: OpenApiDocument = {
    openapi: "3.1.0",
    info: { title: "Strict SDK Check", version: "1.0.0" },
    tags: [],
    components: { schemas: {} },
    paths: {
      "/healthz": {
        get: {
          operationId: "healthz",
          responses: {
            "200": {
              description: "OK",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["ok"],
                    properties: { ok: { type: "boolean" } },
                  },
                },
              },
            },
          },
        },
      },
      "/orders": {
        post: {
          operationId: "createOrder",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["sku"],
                  properties: { sku: { type: "string" } },
                },
              },
            },
          },
          responses: {
            "201": {
              description: "Created",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["id"],
                    properties: { id: { type: "string" } },
                  },
                },
              },
            },
          },
        },
      },
      "/orders/{id}": {
        get: {
          operationId: "getOrder",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "expand", in: "query", required: false, schema: { type: "string" } },
            { name: "x-tenant", in: "header", required: false, schema: { type: "string" } },
          ],
          responses: {
            "200": {
              description: "OK",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["id"],
                    properties: { id: { type: "string" } },
                  },
                },
              },
            },
          },
        },
      },
    },
  };

  const sdkCode = generateTypeScriptClient(mixedDoc, { tanstackQuery: true });
  const dir = mkdtempSync(join(tmpdir(), "sunx-openapi-strict-sdk-"));
  const file = join(dir, "client.ts");
  try {
    await Bun.write(file, sdkCode);
    await Bun.write(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ESNext",
          module: "Preserve",
          moduleResolution: "bundler",
          noEmit: true,
          strict: true,
          noUncheckedIndexedAccess: true,
          skipLibCheck: true,
          lib: ["ESNext", "DOM"],
        },
        include: ["client.ts"],
      }),
    );

    const tc = Bun.spawnSync([process.execPath, "check"], { cwd: dir });
    if (tc.exitCode !== 0) {
      throw new Error(
        `Generated SDK failed strict check:\n${tc.stdout.toString()}\n${tc.stderr.toString()}`,
      );
    }
    expect(tc.exitCode).toBe(0);

    // Runtime check: per-request headers (e.g. Idempotency-Key) work even on routes without header schema
    const seenKeys: Array<string | null> = [];
    const mod = (await import(pathToFileURL(file).href)) as {
      createApiClient: (opts: { baseUrl: string; fetch: (r: Request) => Promise<Response> }) => {
        createOrder: (input: {
          body: { sku: string };
          headers?: Readonly<Record<string, string>>;
        }) => Promise<{ id: string }>;
      };
    };
    const api = mod.createApiClient({
      baseUrl: "http://sdk.local",
      fetch: async (req) => {
        seenKeys.push(req.headers.get("idempotency-key"));
        return Response.json({ id: "ord-1" }, { status: 201 });
      },
    });
    expect(
      await api.createOrder({ body: { sku: "book" }, headers: { "Idempotency-Key": "k-123" } }),
    ).toEqual({ id: "ord-1" });
    expect(seenKeys).toEqual(["k-123"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
