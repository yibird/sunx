// @sunxjs/transform-ignore
import type { WebhookAlgorithm } from "./types.ts";

export function parseEpochSeconds(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return undefined;
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n <= 0) return undefined;
  // Normalize millisecond timestamps (>= 1e11) to seconds for tolerance comparison
  return n >= 100_000_000_000 ? Math.floor(n / 1000) : n;
}

export interface ExtractedSignatureData {
  readonly rawTimestamp: string | undefined;
  readonly timestampSec: number | undefined;
  readonly id: string | undefined;
  readonly candidates: readonly string[];
}

export function stripKnownPrefix(token: string, algorithm: WebhookAlgorithm): string {
  const t = token.trim();
  const eq = t.indexOf("=");
  if (eq > 0) {
    const head = t.slice(0, eq).toLowerCase();
    if (head === algorithm || head === "v1" || head === "sig") {
      return t.slice(eq + 1);
    }
  }
  return t;
}

export function extractStripeHeader(rawHeader: string): ExtractedSignatureData | undefined {
  let rawTs: string | undefined;
  const candidates: string[] = [];
  let start = 0;
  while (start < rawHeader.length) {
    let comma = rawHeader.indexOf(",", start);
    if (comma === -1) comma = rawHeader.length;
    const part = rawHeader.slice(start, comma).trim();
    const eq = part.indexOf("=");
    if (eq > 0) {
      const k = part.slice(0, eq).trim();
      const v = part.slice(eq + 1).trim();
      if (k === "t" && rawTs === undefined) rawTs = v;
      else if (k === "v1" && v) candidates.push(v);
    }
    start = comma + 1;
  }
  if (!rawTs || candidates.length === 0) return undefined;
  const tsSec = parseEpochSeconds(rawTs);
  if (tsSec === undefined) return undefined;
  return { rawTimestamp: rawTs, timestampSec: tsSec, id: undefined, candidates };
}

export function extractStandardWebhooks(
  sigHeader: string,
  tsHeader: string | null,
  idHeader: string | null,
): ExtractedSignatureData | undefined {
  if (!tsHeader || !idHeader) return undefined;
  const rawTs = tsHeader.trim();
  const id = idHeader.trim();
  if (!rawTs || !id) return undefined;
  const tsSec = parseEpochSeconds(rawTs);
  if (tsSec === undefined) return undefined;

  const candidates: string[] = [];
  const parts = sigHeader.trim().split(/\s+/);
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    if (p.startsWith("v1,") && p.length > 3) {
      candidates.push(p.slice(3));
    }
  }
  if (candidates.length === 0) return undefined;
  return { rawTimestamp: rawTs, timestampSec: tsSec, id, candidates };
}
