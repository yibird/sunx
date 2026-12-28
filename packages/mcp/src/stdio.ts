// @sunxjs/transform-ignore
import { McpErrorCode } from "./errors.ts";
import { handleMcpPayload, type McpProtocolHost } from "./protocol.ts";

export interface StdioTransportOptions {
  readonly input?: ReadableStream<Uint8Array>;
  readonly write?: (line: string) => void | Promise<void>;
  readonly signal?: AbortSignal;
}

/**
 * Runs an MCP server over newline-delimited JSON-RPC stdio framing.
 * Ideal for local IDE / desktop agent integrations.
 */
export async function runMcpStdio(
  host: McpProtocolHost,
  options: StdioTransportOptions = {},
): Promise<void> {
  const input = options.input ?? (Bun.stdin.stream() as ReadableStream<Uint8Array>);
  const write =
    options.write ??
    ((line: string) => {
      process.stdout.write(`${line}\n`);
    });
  const reader = input.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const processLine = async (line: string): Promise<void> => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let payload: unknown;
    try {
      payload = JSON.parse(trimmed);
    } catch {
      await write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: McpErrorCode.ParseError, message: "Invalid JSON line." },
        }),
      );
      return;
    }
    const response = await handleMcpPayload(host, payload, { signal: options.signal });
    if (response !== null) {
      await write(JSON.stringify(response));
    }
  };

  try {
    while (true) {
      if (options.signal?.aborted) break;
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        await processLine(line);
        newlineIdx = buffer.indexOf("\n");
      }
    }
    if (buffer.trim()) {
      await processLine(buffer);
    }
  } finally {
    reader.releaseLock();
  }
}

export function createStdioMcpTransport(
  host: McpProtocolHost,
  options: StdioTransportOptions = {},
) {
  return {
    start: () => runMcpStdio(host, options),
  };
}
