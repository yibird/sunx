export function isAbortError(error: unknown, signal: AbortSignal | undefined): boolean {
  if (!signal?.aborted) return false;
  if (error === signal.reason) return true;
  return isError(error) && error.name === "AbortError";
}

import { isError } from "@sunxjs/core/internal";

export function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (isError(reason)) return reason;
  const err = new Error(reason === undefined ? "Transaction aborted." : String(reason));
  err.name = "AbortError";
  return err;
}
