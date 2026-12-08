import type { BunRequest } from "bun";
import { HttpError, HttpValidationError } from "../error/errors.ts";
import { HttpStatus } from "../error/status.ts";
import type { HttpContext } from "../types.ts";
import {
  isStandardSchema,
  type HttpSchema,
  type HttpValidationIssue,
  type MultipartLimits,
  type RouteInput,
  type RouteInputSchemas,
  type SchemaAdapter,
  type SchemaIssue,
  type SchemaPathSegment,
  type SchemaSource,
} from "./schema.ts";

interface MutableInput {
  params?: unknown;
  query?: unknown;
  headers?: unknown;
  body?: unknown;
}

/** 客户端请求体解码失败的内部哨兵错误，用于生成安全的 400 校验消息而不泄露底层异常细节。 */
class BodyDecodeError extends Error {}

function entriesToObject(entries: Iterable<readonly [string, unknown]>): Record<string, unknown> {
  // query/form 键来自客户端；null 原型避免 __proto__/constructor 影响对象原型。
  const output: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [key, value] of entries) {
    const existing = output[key];
    if (existing === undefined) output[key] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else output[key] = [existing, value];
  }
  return output;
}

function headersToObject(headers: Headers): Record<string, string> {
  // 请求头键同样来自不可信客户端；使用 null 原型避免原型污染。
  const output: Record<string, string> = Object.create(null) as Record<string, string>;
  headers.forEach((value, key) => {
    output[key] = value;
  });
  return output;
}

/** 将 Standard Schema / Adapter 的路径段严格归一化为 JSON 安全的 `string | number` 数组。 */
function normalizePath(
  path: readonly SchemaPathSegment[] | undefined,
): readonly (string | number)[] | undefined {
  if (!Array.isArray(path) || path.length === 0) return undefined;
  const normalized: (string | number)[] = [];
  for (const segment of path) {
    const raw =
      typeof segment === "object" && segment !== null && "key" in segment ? segment.key : segment;
    if (typeof raw === "string" || typeof raw === "number") {
      normalized.push(raw);
    } else if (typeof raw === "symbol") {
      normalized.push(raw.description ?? raw.toString());
    } else {
      normalized.push(String(raw));
    }
  }
  return normalized;
}

/**
 * 严格裁剪校验 issue 字段为 `{ source, path?, message }`：
 * 绝不透传验证器原始对象（如 Valibot 的 `input`/`received`），防止泄露敏感请求体或在 BigInt/循环引用上导致序列化崩溃。
 */
function normalizeIssue(issue: SchemaIssue | undefined, source: SchemaSource): HttpValidationIssue {
  const message =
    typeof issue?.message === "string" && issue.message.length > 0
      ? issue.message
      : "Validation failed";
  const path = normalizePath(issue?.path);
  return path === undefined ? { source, message } : { source, path, message };
}

function isAllowedMimeType(mime: string, allowed: readonly string[]): boolean {
  for (const raw of allowed) {
    const pattern = raw.trim().toLowerCase();
    if (pattern === "*/*" || pattern === mime) return true;
    if (pattern.endsWith("/*") && mime.startsWith(pattern.slice(0, -1))) return true;
  }
  return false;
}

/** 校验 multipart 表单中的上传文件数量、单文件大小与 MIME 白名单，违规抛出 413/415 `HttpError`。 */
function enforceMultipartLimits(
  entries: Iterable<readonly [string, unknown]>,
  limits: MultipartLimits,
): void {
  let fileCount = 0;
  for (const [, value] of entries) {
    if (!(value instanceof Blob)) continue;
    fileCount++;
    if (limits.maxFiles !== undefined && fileCount > limits.maxFiles) {
      throw new HttpError(
        HttpStatus.CONTENT_TOO_LARGE,
        `Too many uploaded files (max ${limits.maxFiles}).`,
      );
    }
    if (limits.maxFileSize !== undefined && value.size > limits.maxFileSize) {
      throw new HttpError(
        HttpStatus.CONTENT_TOO_LARGE,
        `Uploaded file exceeds maximum size of ${limits.maxFileSize} bytes.`,
      );
    }
    if (limits.allowedMimeTypes !== undefined) {
      const mime = (value.type || "").split(";", 1)[0]!.trim().toLowerCase();
      if (!mime || !isAllowedMimeType(mime, limits.allowedMimeTypes)) {
        throw new HttpError(
          HttpStatus.UNSUPPORTED_MEDIA_TYPE,
          `Unsupported file MIME type "${mime || "unknown"}".`,
        );
      }
    }
  }
}

interface DecodeBodyOptions {
  readonly preserveRawBody?: boolean;
  readonly limits?: MultipartLimits;
}

async function decodeBody(request: BunRequest, options?: DecodeBodyOptions): Promise<unknown> {
  if (request.bodyUsed) {
    // 若前置中间件已消费请求体，属于服务端编排错误而非客户端输入格式错误。
    throw new HttpError(500, "Request body was already consumed before input validation.", {
      expose: false,
    });
  }
  if (request.body === null) return undefined;
  const transferEncoding = request.headers.get("transfer-encoding");
  const contentLength = request.headers.get("content-length")?.trim();
  if (!transferEncoding && contentLength === "0") return undefined;

  // 仅当路由显式启用 `preserveRawBody: true` 时克隆请求体，默认直接消费以节省 2–3× 内存开销。
  const source = options?.preserveRawBody === true ? request.clone() : request;
  const contentType = (request.headers.get("content-type") ?? "")
    .split(";", 1)[0]!
    .trim()
    .toLowerCase();

  if (contentType === "application/json" || contentType.endsWith("+json")) {
    let raw: string;
    try {
      raw = await source.text();
    } catch {
      throw new BodyDecodeError("Invalid request body: unable to read JSON payload.");
    }
    if (raw.trim().length === 0) return undefined;
    try {
      return JSON.parse(raw);
    } catch {
      throw new BodyDecodeError("Invalid request body: malformed JSON.");
    }
  }

  if (
    contentType === "application/x-www-form-urlencoded" ||
    contentType === "multipart/form-data"
  ) {
    let formData: Awaited<ReturnType<BunRequest["formData"]>>;
    try {
      formData = await source.formData();
    } catch {
      throw new BodyDecodeError("Invalid request body: malformed form data.");
    }
    const entries = formData as unknown as Iterable<readonly [string, unknown]>;
    if (contentType === "multipart/form-data" && options?.limits !== undefined) {
      enforceMultipartLimits(entries, options.limits);
    }
    return entriesToObject(entries);
  }

  if (contentType === "application/octet-stream") {
    try {
      return new Uint8Array(await source.arrayBuffer());
    } catch {
      throw new BodyDecodeError("Invalid request body: unable to read binary payload.");
    }
  }

  try {
    return await source.text();
  } catch {
    throw new BodyDecodeError("Invalid request body: unable to read text payload.");
  }
}

async function validateSource(
  schema: HttpSchema,
  value: unknown,
  ctx: HttpContext,
  source: SchemaSource,
  input: MutableInput,
  issues: HttpValidationIssue[],
): Promise<void> {
  const result = await (isStandardSchema(schema)
    ? schema["~standard"].validate(value)
    : (schema as SchemaAdapter).validate(value, {
        source,
        request: ctx.request,
        route: ctx.route,
      }));

  if (!result || typeof result !== "object") {
    throw new HttpError(500, `Schema adapter for "${source}" returned an invalid result.`, {
      expose: false,
    });
  }
  if ("issues" in result && result.issues !== undefined) {
    if (!Array.isArray(result.issues) || result.issues.length === 0) {
      issues.push({ source, message: "Validation failed" });
    } else {
      for (const issue of result.issues) issues.push(normalizeIssue(issue, source));
    }
    return;
  }
  if (!("value" in result)) {
    throw new HttpError(500, `Schema adapter for "${source}" returned an invalid result.`, {
      expose: false,
    });
  }
  input[source] = result.value;
}

/**
 * 校验并转换声明的输入源。失败汇总为 HttpValidationError；未声明的源不读取、不解析。
 */
export async function validateRouteInput(
  schemas: RouteInputSchemas,
  ctx: HttpContext,
): Promise<RouteInput> {
  const input: MutableInput = {};
  const issues: HttpValidationIssue[] = [];

  if (schemas.params)
    await validateSource(schemas.params, ctx.params, ctx, "params", input, issues);
  if (schemas.query)
    await validateSource(schemas.query, entriesToObject(ctx.query), ctx, "query", input, issues);
  if (schemas.headers)
    await validateSource(
      schemas.headers,
      headersToObject(ctx.headers),
      ctx,
      "headers",
      input,
      issues,
    );

  if (schemas.body) {
    let body: unknown;
    let decoded = true;
    try {
      body = await decodeBody(ctx.request, {
        preserveRawBody: schemas.preserveRawBody,
        limits: schemas.limits,
      });
    } catch (cause) {
      if (cause instanceof HttpError) throw cause;
      decoded = false;
      issues.push({
        source: "body",
        message: cause instanceof BodyDecodeError ? cause.message : "Invalid request body",
      });
    }
    if (decoded) await validateSource(schemas.body, body, ctx, "body", input, issues);
  }

  if (issues.length > 0) throw new HttpValidationError(issues);
  return input;
}
