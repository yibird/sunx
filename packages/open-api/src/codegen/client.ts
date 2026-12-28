import type { JsonSchema, OpenApiDocument, OperationObject } from "../types.ts";

/** Options controlling generated TypeScript Fetch SDK output. */
export interface GenerateClientOptions {
  /** Factory function name. Default: `"createApiClient"`. */
  readonly clientName?: string;
  /** Also emit zero-dependency TanStack Query option helpers (`queryOptions`/`mutationOptions`). */
  readonly tanstackQuery?: boolean;
  /** Custom banner comment prepended to generated code. */
  readonly banner?: string;
}

const HTTP_METHODS = ["get", "post", "put", "patch", "delete", "head", "options"] as const;

function sanitizeIdentifier(raw: string): string {
  const cleaned = raw
    .replaceAll(/[^A-Za-z0-9_]+/g, " ")
    .trim()
    .split(/\s+/)
    .map((part, idx) =>
      idx === 0
        ? part.charAt(0).toLowerCase() + part.slice(1)
        : part.charAt(0).toUpperCase() + part.slice(1),
    )
    .join("");
  if (!cleaned) return "operation";
  return /^[0-9]/.test(cleaned) ? `op${cleaned}` : cleaned;
}

function sanitizeTypeName(raw: string): string {
  const cleaned = raw
    .replaceAll(/[^A-Za-z0-9_]+/g, " ")
    .trim()
    .split(/\s+/)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
  return /^[0-9]/.test(cleaned) ? `Schema${cleaned}` : cleaned || "Schema";
}

function refToTypeName(ref: string): string {
  const segments = ref.split("/");
  return sanitizeTypeName(segments[segments.length - 1] ?? "Unknown");
}

function schemaToTs(schema: JsonSchema | undefined, indent = 0): string {
  if (!schema || typeof schema !== "object") return "unknown";
  if (typeof schema.$ref === "string") {
    return refToTypeName(schema.$ref);
  }
  const nullable = schema.nullable === true;
  const wrap = (ts: string) => (nullable ? `(${ts}) | null` : ts);

  if ("const" in schema) {
    return wrap(JSON.stringify(schema.const));
  }
  if (Array.isArray(schema.enum)) {
    return wrap(schema.enum.map((v) => JSON.stringify(v)).join(" | ") || "never");
  }
  if (Array.isArray(schema.oneOf)) {
    return wrap(
      schema.oneOf.map((s) => schemaToTs(s as JsonSchema, indent)).join(" | ") || "never",
    );
  }
  if (Array.isArray(schema.anyOf)) {
    return wrap(
      schema.anyOf.map((s) => schemaToTs(s as JsonSchema, indent)).join(" | ") || "never",
    );
  }
  if (Array.isArray(schema.allOf)) {
    return wrap(
      schema.allOf.map((s) => schemaToTs(s as JsonSchema, indent)).join(" & ") || "unknown",
    );
  }
  if (Array.isArray(schema.type)) {
    return schema.type
      .map((t) => schemaToTs({ ...schema, type: t, nullable: false } as JsonSchema, indent))
      .join(" | ");
  }

  switch (schema.type) {
    case "string":
      return wrap("string");
    case "number":
    case "integer":
      return wrap("number");
    case "boolean":
      return wrap("boolean");
    case "null":
      return "null";
    case "array": {
      const items = schema.items;
      if (Array.isArray(items)) {
        return wrap(`[${items.map((it) => schemaToTs(it as JsonSchema, indent)).join(", ")}]`);
      }
      return wrap(`Array<${schemaToTs(items as JsonSchema | undefined, indent)}>`);
    }
    case "object":
    default: {
      const props = schema.properties as Record<string, JsonSchema> | undefined;
      if (props && Object.keys(props).length > 0) {
        const req = new Set(Array.isArray(schema.required) ? schema.required : []);
        const pad = "  ".repeat(indent + 1);
        const closePad = "  ".repeat(indent);
        const fields = Object.entries(props).map(([key, val]) => {
          const safeKey = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : JSON.stringify(key);
          const opt = req.has(key) ? "" : "?";
          return `${pad}readonly ${safeKey}${opt}: ${schemaToTs(val, indent + 1)};`;
        });
        return wrap(`{\n${fields.join("\n")}\n${closePad}}`);
      }
      if (schema.additionalProperties === false) {
        return wrap("Record<string, never>");
      }
      if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
        return wrap(
          `Record<string, ${schemaToTs(schema.additionalProperties as JsonSchema, indent)}>`,
        );
      }
      if (schema.type === "object") return wrap("Record<string, unknown>");
      return wrap("unknown");
    }
  }
}

function pickSuccessResponse(op: OperationObject): JsonSchema | undefined {
  const responses = op.responses ?? {};
  for (const code of ["200", "201", "202", "203"]) {
    const entry = responses[code];
    const jsonMedia = entry?.content?.["application/json"];
    if (jsonMedia?.schema) return jsonMedia.schema;
  }
  return undefined;
}

function pickRequestBody(
  op: OperationObject,
): { schema: JsonSchema; required: boolean } | undefined {
  const rb = op.requestBody;
  if (!rb) return undefined;
  const jsonMedia = rb.content?.["application/json"];
  if (!jsonMedia?.schema) return undefined;
  return { schema: jsonMedia.schema, required: rb.required === true };
}

/**
 * Generates a standalone, zero-dependency TypeScript Fetch SDK from an `OpenApiDocument`.
 * Optionally emits TanStack Query option helpers when `tanstackQuery: true`.
 */
export function generateTypeScriptClient(
  doc: OpenApiDocument,
  options: GenerateClientOptions = {},
): string {
  const clientName = options.clientName ?? "createApiClient";
  const banner = options.banner ?? "// Generated by @sunxjs/openapi. Do not edit manually.";
  const lines: string[] = [banner, ""];

  // 1. Component schemas
  const schemas = doc.components?.schemas ?? {};
  for (const [name, schema] of Object.entries(schemas)) {
    lines.push(`export type ${sanitizeTypeName(name)} = ${schemaToTs(schema, 0)};`);
    lines.push("");
  }

  // 2. Runtime client boilerplate
  lines.push(
    `export class ApiClientError extends Error {
  readonly status: number;
  readonly data: unknown;
  readonly response: Response;

  constructor(status: number, data: unknown, response: Response, label: string) {
    super(\`API request \${label} failed with status \${status}\`);
    this.name = "ApiClientError";
    this.status = status;
    this.data = data;
    this.response = response;
  }
}

export interface ApiClientOptions {
  readonly baseUrl: string;
  readonly fetch?: (request: Request) => Response | Promise<Response>;
  readonly headers?: Readonly<Record<string, string>>;
}

function __buildUrl(baseUrl: string, path: string, query?: Record<string, unknown>): string {
  const normalizedBase = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
  const url = new URL(\`\${normalizedBase}\${path}\`);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null) continue;
      if (Array.isArray(v)) {
        for (const item of v) if (item !== undefined && item !== null) url.searchParams.append(k, String(item));
      } else {
        url.searchParams.set(k, String(v));
      }
    }
  }
  return url.href;
}

async function __request<T>(
  opts: ApiClientOptions,
  method: string,
  path: string,
  input?: {
    query?: Record<string, unknown>;
    headers?: Record<string, string | undefined>;
    body?: unknown;
    signal?: AbortSignal;
  },
): Promise<T> {
  const url = __buildUrl(opts.baseUrl, path, input?.query);
  const headers = new Headers(opts.headers);
  if (input?.headers) {
    for (const [k, v] of Object.entries(input.headers)) {
      if (v !== undefined) headers.set(k, String(v));
    }
  }
  let body: BodyInit | undefined;
  if (input?.body !== undefined) {
    if (!headers.has("content-type")) headers.set("content-type", "application/json; charset=utf-8");
    body = JSON.stringify(input.body);
  }
  const req = new Request(url, {
    method,
    headers,
    ...(body === undefined || method === "GET" || method === "HEAD" ? {} : { body }),
    ...(input?.signal ? { signal: input.signal } : {}),
  });
  const fetcher = opts.fetch ?? ((r: Request) => globalThis.fetch(r));
  const res = await fetcher(req);
  const ct = res.headers.get("content-type")?.toLowerCase() ?? "";
  const data =
    res.status === 204 || res.status === 205 || res.status === 304
      ? undefined
      : ct.includes("json")
        ? await res.json()
        : await res.text();
  if (!res.ok) {
    throw new ApiClientError(res.status, data, res, \`\${method} \${url}\`);
  }
  return data as T;
}
`,
  );

  // 3. Collect operations
  const usedNames = new Set<string>();
  const methods: string[] = [];
  const tanstackHelpers: string[] = [];

  for (const [pathTemplate, item] of Object.entries(doc.paths ?? {})) {
    for (const method of HTTP_METHODS) {
      const op = item[method];
      if (!op) continue;
      let opName = sanitizeIdentifier(op.operationId || `${method}_${pathTemplate}`);
      if (usedNames.has(opName)) {
        let suffix = 2;
        while (usedNames.has(`${opName}${suffix}`)) suffix++;
        opName = `${opName}${suffix}`;
      }
      usedNames.add(opName);

      const pathParams = (op.parameters ?? []).filter((p) => p.in === "path");
      const queryParams = (op.parameters ?? []).filter((p) => p.in === "query");
      const headerParams = (op.parameters ?? []).filter((p) => p.in === "header");
      const reqBody = pickRequestBody(op);
      const resSchema = pickSuccessResponse(op);
      const returnType = resSchema ? schemaToTs(resSchema, 1) : "unknown";

      const argFields: string[] = [];
      let hasRequiredArg = false;

      if (pathParams.length > 0) {
        hasRequiredArg = true;
        const fields = pathParams.map(
          (p) => `readonly ${JSON.stringify(p.name)}: ${schemaToTs(p.schema)};`,
        );
        argFields.push(`readonly params: { ${fields.join(" ")} };`);
      }
      if (queryParams.length > 0) {
        const anyReq = queryParams.some((p) => p.required);
        if (anyReq) hasRequiredArg = true;
        const fields = queryParams.map(
          (p) =>
            `readonly ${JSON.stringify(p.name)}${p.required ? "" : "?"}: ${schemaToTs(p.schema)};`,
        );
        argFields.push(`readonly query${anyReq ? "" : "?"}: { ${fields.join(" ")} };`);
      }
      if (headerParams.length > 0) {
        const anyReq = headerParams.some((p) => p.required);
        if (anyReq) hasRequiredArg = true;
        const fields = headerParams.map(
          (p) =>
            `readonly ${JSON.stringify(p.name)}${p.required ? "" : "?"}: ${schemaToTs(p.schema)};`,
        );
        argFields.push(
          `readonly headers${anyReq ? "" : "?"}: { ${fields.join(" ")} readonly [key: string]: string | number | boolean | undefined; };`,
        );
      } else {
        argFields.push("readonly headers?: Readonly<Record<string, string>>;");
      }
      if (reqBody) {
        if (reqBody.required) hasRequiredArg = true;
        argFields.push(
          `readonly body${reqBody.required ? "" : "?"}: ${schemaToTs(reqBody.schema, 1)};`,
        );
      }
      argFields.push("readonly signal?: AbortSignal;");

      const pathExpr =
        pathParams.length > 0
          ? "`" +
            pathTemplate.replaceAll(/\{([^}]+)\}/g, (_m, pName: string) => {
              return `\${encodeURIComponent(String(input.params[${JSON.stringify(pName)}]))}`;
            }) +
            "`"
          : JSON.stringify(pathTemplate);

      const paramSig = `input${hasRequiredArg ? "" : "?"}: { ${argFields.join(" ")} }`;
      methods.push(
        `    async ${opName}(${paramSig}): Promise<${returnType}> {
      return __request<${returnType}>(options, ${JSON.stringify(method.toUpperCase())}, ${pathExpr}, {
        query: ${queryParams.length > 0 ? "input?.query as Record<string, unknown> | undefined" : "undefined"},
        headers: input?.headers as Record<string, string | undefined> | undefined,
        body: ${reqBody ? "input?.body" : "undefined"},
        signal: input?.signal,
      });
    },`,
      );

      if (options.tanstackQuery) {
        const cap = sanitizeTypeName(opName);
        if (method === "get" || method === "head") {
          const keyParts = [JSON.stringify(opName)];
          if (pathParams.length > 0) keyParts.push("input?.params");
          if (queryParams.length > 0) keyParts.push("input?.query");
          tanstackHelpers.push(
            `export function ${opName}QueryOptions(client: ReturnType<typeof ${clientName}>, ${paramSig}) {
  return {
    queryKey: [${keyParts.join(", ")}] as const,
    queryFn: ({ signal }: { signal?: AbortSignal }) =>
      client.${opName}({ ...(input ?? {}), ...(signal === undefined ? {} : { signal }) }),
  };
}`,
          );
        } else {
          tanstackHelpers.push(
            `export function ${opName}MutationOptions(client: ReturnType<typeof ${clientName}>) {
  return {
    mutationKey: [${JSON.stringify(opName)}] as const,
    mutationFn: (variables: { ${argFields.join(" ")} }) => client.${opName}(variables as never),
  };
}
export type ${cap}Result = ${returnType};`,
          );
        }
      }
    }
  }

  lines.push(`export function ${clientName}(options: ApiClientOptions) {`);
  lines.push("  return {");
  lines.push(...methods);
  lines.push("  };");
  lines.push("}");

  if (options.tanstackQuery && tanstackHelpers.length > 0) {
    lines.push("", "// TanStack Query option helpers", ...tanstackHelpers);
  }

  lines.push("");
  return lines.join("\n");
}
