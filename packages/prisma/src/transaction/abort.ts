import { PrismaTransactionError } from "../errors.ts";

export function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  return new PrismaTransactionError(
    reason === undefined ? "Transaction aborted." : `Transaction aborted: ${String(reason)}`,
  );
}

export function isAbortError(error: unknown, signal: AbortSignal | undefined): boolean {
  if (!signal?.aborted) return false;
  return (
    error === signal.reason ||
    (error instanceof Error && error.message === abortReason(signal).message)
  );
}
