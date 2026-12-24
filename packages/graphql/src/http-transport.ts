import { createHash } from "node:crypto";
import { GraphQLProtocolError } from "./errors.ts";
import { isArray, isString } from "@sunxjs/core/internal";

export interface ParsedGraphQLRequest {
  readonly query: string;
  readonly variables?: Record<string, unknown>;
  readonly operationName?: string;
}

export interface GraphiQLOptions {
  readonly title?: string;
  readonly endpoint?: string;
  readonly subscriptionEndpoint?: string;
}

const MAX_BODY_MESSAGE = (limit: number) =>
  `Request body exceeds the maximum allowed size of ${limit} bytes.`;

/**
 * 严格按字节上限读取 HTTP 请求体（同时检查 `Content-Length` 与流式分块），超出即抛 413。
 */
export async function readBoundedBody(request: Request, maxBytes: number): Promise<string> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const len = Number(declared);
    if (Number.isFinite(len) && len > maxBytes) {
      throw new GraphQLProtocolError(MAX_BODY_MESSAGE(maxBytes), 413, "PAYLOAD_TOO_LARGE");
    }
  }
  if (!request.body) return "";

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new GraphQLProtocolError(MAX_BODY_MESSAGE(maxBytes), 413, "PAYLOAD_TOO_LARGE");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (chunks.length === 0) return "";
  if (chunks.length === 1) return new TextDecoder().decode(chunks[0]);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

/**
 * 按 GraphQL-over-HTTP 规范解析 GET / POST 请求参数。
 */
export async function parseGraphQLHttpRequest(
  request: Request,
  maxBodyBytes: number,
): Promise<ParsedGraphQLRequest> {
  const method = request.method.toUpperCase();

  if (method === "GET") {
    const url = new URL(request.url);
    const query = url.searchParams.get("query");
    if (!query || query.trim().length === 0) {
      throw new GraphQLProtocolError("Missing GraphQL query parameter.", 400, "BAD_REQUEST");
    }
    const rawVars = url.searchParams.get("variables");
    let variables: Record<string, unknown> | undefined;
    if (rawVars) {
      try {
        const parsed = JSON.parse(rawVars);
        if (!parsed || typeof parsed !== "object" || isArray(parsed)) {
          throw new Error("Variables must be a JSON object.");
        }
        variables = parsed as Record<string, unknown>;
      } catch {
        throw new GraphQLProtocolError("Invalid JSON in variables parameter.", 400, "BAD_REQUEST");
      }
    }
    const opName = url.searchParams.get("operationName") || undefined;
    return { query, variables, operationName: opName };
  }

  if (method === "POST") {
    const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
    if (!contentType.includes("application/json") && !contentType.includes("+json")) {
      throw new GraphQLProtocolError(
        "Unsupported Media Type. Expected application/json.",
        415,
        "UNSUPPORTED_MEDIA_TYPE",
      );
    }
    const rawText = await readBoundedBody(request, maxBodyBytes);
    if (!rawText.trim()) {
      throw new GraphQLProtocolError("Empty GraphQL request body.", 400, "BAD_REQUEST");
    }
    let body: unknown;
    try {
      body = JSON.parse(rawText);
    } catch {
      throw new GraphQLProtocolError("Invalid JSON request body.", 400, "BAD_REQUEST");
    }
    if (isArray(body)) {
      throw new GraphQLProtocolError(
        "Batched GraphQL HTTP requests are not supported.",
        400,
        "BAD_REQUEST",
      );
    }
    if (!body || typeof body !== "object") {
      throw new GraphQLProtocolError(
        "GraphQL request body must be a JSON object.",
        400,
        "BAD_REQUEST",
      );
    }
    const rec = body as { query?: unknown; variables?: unknown; operationName?: unknown };
    if (!isString(rec.query) || rec.query.trim().length === 0) {
      throw new GraphQLProtocolError(
        "GraphQL query must be a non-empty string.",
        400,
        "BAD_REQUEST",
      );
    }
    if (
      rec.variables !== undefined &&
      rec.variables !== null &&
      (typeof rec.variables !== "object" || isArray(rec.variables))
    ) {
      throw new GraphQLProtocolError(
        "GraphQL variables must be a JSON object.",
        400,
        "BAD_REQUEST",
      );
    }
    if (
      rec.operationName !== undefined &&
      rec.operationName !== null &&
      !isString(rec.operationName)
    ) {
      throw new GraphQLProtocolError("GraphQL operationName must be a string.", 400, "BAD_REQUEST");
    }
    return {
      query: rec.query,
      variables: rec.variables ? (rec.variables as Record<string, unknown>) : undefined,
      operationName: rec.operationName ? rec.operationName : undefined,
    };
  }

  throw new GraphQLProtocolError(`Method ${method} not allowed.`, 405, "METHOD_NOT_ALLOWED");
}

/** 根据客户端 `Accept` 头协商响应 Content-Type。 */
export function negotiateResponseContentType(request: Request): {
  readonly contentType: string;
  readonly isGraphQLResponseJson: boolean;
} {
  const accept = request.headers.get("accept")?.toLowerCase() ?? "";
  if (accept.includes("application/graphql-response+json")) {
    return {
      contentType: "application/graphql-response+json; charset=utf-8",
      isGraphQLResponseJson: true,
    };
  }
  return {
    contentType: "application/json; charset=utf-8",
    isGraphQLResponseJson: false,
  };
}

/** 是否请求 SSE 订阅流（`graphql-sse` 兼容）。 */
export function wantsEventStream(request: Request): boolean {
  const accept = request.headers.get("accept")?.toLowerCase() ?? "";
  return accept.includes("text/event-stream");
}

/** 是否浏览器打开 GraphiQL IDE 页面。 */
export function wantsGraphiQL(request: Request): boolean {
  if (request.method.toUpperCase() !== "GET") return false;
  const url = new URL(request.url);
  if (url.searchParams.has("query")) return false;
  const accept = request.headers.get("accept")?.toLowerCase() ?? "";
  return accept.includes("text/html");
}

/** 生成带严格 CSP 的 GraphiQL HTML 页面（内联脚本使用 SHA-256 哈希放行）。 */
export function renderGraphiQLResponse(path: string, options: GraphiQLOptions = {}): Response {
  const title = (options.title ?? "Sunx GraphQL").replace(/[<>&"']/g, "");
  const endpoint = options.endpoint ?? path;
  const wsPath = options.subscriptionEndpoint ?? endpoint;

  const inlineScript = `
    import React from "https://esm.sh/react@19.0.0";
    import { createRoot } from "https://esm.sh/react-dom@19.0.0/client";
    import { GraphiQL } from "https://esm.sh/graphiql@4.0.0?deps=react@19.0.0,react-dom@19.0.0";
    import { createGraphiQLFetcher } from "https://esm.sh/@graphiql/toolkit@0.11.0";
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const fetcher = createGraphiQLFetcher({
      url: ${JSON.stringify(endpoint)},
      subscriptionUrl: proto + "//" + location.host + ${JSON.stringify(wsPath)},
    });
    createRoot(document.getElementById("graphiql")).render(React.createElement(GraphiQL, { fetcher }));
  `.trim();

  const hash = createHash("sha256").update(inlineScript).digest("base64");
  const csp = [
    "default-src 'self'",
    `script-src 'sha256-${hash}' https://esm.sh`,
    "style-src 'unsafe-inline' https://esm.sh",
    "connect-src 'self' ws: wss:",
    "img-src 'self' data:",
    "frame-ancestors 'none'",
  ].join("; ");

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title}</title>
  <link rel="stylesheet" href="https://esm.sh/graphiql@4.0.0/graphiql.min.css" />
  <style>body, html, #graphiql { height: 100%; margin: 0; overflow: hidden; }</style>
</head>
<body>
  <div id="graphiql">Loading GraphiQL...</div>
  <script type="module">${inlineScript}</script>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": csp,
      "x-content-type-options": "nosniff",
    },
  });
}

const enc = new TextEncoder();

/** 将 `AsyncIterable<ExecutionResult>` 编码为 `graphql-sse` 格式的 `Response`。 */
export function createGraphQLSseResponse(
  iterable: AsyncIterable<unknown>,
  signal: AbortSignal,
  onComplete?: (eventCount: number) => void,
): Response {
  const it = iterable[Symbol.asyncIterator]();
  let closed = false;
  let eventCount = 0;

  const stop = () => {
    if (closed) return;
    closed = true;
    void it.return?.()?.catch(() => {});
    onComplete?.(eventCount);
  };

  signal.addEventListener("abort", stop, { once: true });

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        while (!closed) {
          const step = await it.next();
          if (closed || step.done) break;
          eventCount++;
          controller.enqueue(enc.encode(`event: next\ndata: ${JSON.stringify(step.value)}\n\n`));
        }
        if (!closed) {
          controller.enqueue(enc.encode("event: complete\ndata:\n\n"));
          controller.close();
        }
      } catch {
        if (!closed) {
          controller.enqueue(enc.encode("event: complete\ndata:\n\n"));
          controller.close();
        }
      } finally {
        signal.removeEventListener("abort", stop);
        stop();
      }
    },
    cancel() {
      signal.removeEventListener("abort", stop);
      stop();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
    },
  });
}
