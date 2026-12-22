import { RpcConfigurationError } from "../errors.ts";
import { normalizePrefixCore } from "../request.ts";

const DEFAULT_PREFIX = "/rpc";

const textEncoder = new TextEncoder();

export function normalizePrefix(prefix: string | undefined): string {
  const raw = (prefix ?? DEFAULT_PREFIX).trim();
  const cleaned = normalizePrefixCore(raw);
  if (cleaned.includes("..") || cleaned.includes("?") || cleaned.includes("#")) {
    throw new RpcConfigurationError(`Invalid RPC prefix "${raw}".`);
  }
  return cleaned;
}

export function formatSseFrame(event: string, data: string): Uint8Array {
  const lines = data.split(/\r?\n/);
  let payload = `event: ${event}\n`;
  for (const line of lines) {
    payload += `data: ${line}\n`;
  }
  payload += "\n";
  return textEncoder.encode(payload);
}
