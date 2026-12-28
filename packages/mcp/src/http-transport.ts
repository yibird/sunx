// @sunxjs/transform-ignore
import { json, SseStream, type HttpContext } from "@sunxjs/http";
import { McpErrorCode } from "./errors.ts";
import { handleMcpPayload, type McpProtocolHost } from "./protocol.ts";

export interface McpSessionRecord {
  readonly id: string;
  readonly createdAt: number;
  readonly stream?: SseStream;
}

export class McpSessionTracker {
  readonly #sessions = new Map<string, McpSessionRecord>();

  ensure(existingId: string | null): McpSessionRecord {
    if (existingId && this.#sessions.has(existingId)) {
      return this.#sessions.get(existingId)!;
    }
    const id = existingId && existingId.trim().length > 0 ? existingId : crypto.randomUUID();
    const record: McpSessionRecord = { id, createdAt: Date.now() };
    this.#sessions.set(id, record);
    return record;
  }

  delete(id: string | null): boolean {
    if (!id) return false;
    const rec = this.#sessions.get(id);
    if (!rec) return false;
    this.#sessions.delete(id);
    rec.stream?.close();
    return true;
  }

  size(): number {
    return this.#sessions.size;
  }
}

export function createMcpHttpHandlers(host: McpProtocolHost) {
  const sessions = new McpSessionTracker();

  return {
    sessions,
    async post(ctx: HttpContext): Promise<Response> {
      let body: unknown;
      try {
        body = await ctx.request.json();
      } catch {
        return json(
          {
            jsonrpc: "2.0",
            id: null,
            error: { code: McpErrorCode.ParseError, message: "Invalid JSON payload." },
          },
          { status: 400 },
        );
      }

      const incomingSession = ctx.headers.get("mcp-session-id");
      const session = sessions.ensure(incomingSession);
      const response = await handleMcpPayload(host, body, {
        signal: ctx.signal,
        sessionId: session.id,
        headers: ctx.headers,
      });

      const headers = { "mcp-session-id": session.id };
      if (response === null) {
        return new Response(null, { status: 202, headers });
      }
      return json(response, { status: 200, headers });
    },
    get(ctx: HttpContext): Response {
      const incomingSession = ctx.headers.get("mcp-session-id");
      const session = sessions.ensure(incomingSession);
      const stream = new SseStream();
      const off = ctx.onAbort(() => stream.close());
      stream.onClose(off);
      stream.send({ event: "endpoint", data: JSON.stringify({ sessionId: session.id }) });
      return stream.toResponse({ "mcp-session-id": session.id });
    },
    del(ctx: HttpContext): Response {
      const incomingSession = ctx.headers.get("mcp-session-id");
      sessions.delete(incomingSession);
      return new Response(null, { status: 204 });
    },
  };
}
