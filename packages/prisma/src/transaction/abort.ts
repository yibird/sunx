import { PrismaTransactionError } from "../errors.ts";
import { isError } from "@sunxjs/core/internal";

export function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (isError(reason)) return reason;
  return new PrismaTransactionError(
    reason === undefined ? "Transaction aborted." : `Transaction aborted: ${String(reason)}`,
  );
}

export function isAbortError(error: unknown, signal: AbortSignal | undefined): boolean {
  if (!signal?.aborted) return false;
  return (
    error === signal.reason || (isError(error) && error.message === abortReason(signal).message)
  );
}
