// @sunxjs/transform-ignore
export async function scanBody(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<number> {
  const reader = body?.getReader();
  if (!reader) return -1;
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return total;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => undefined);
        return -2;
      }
    }
  } finally {
    reader.releaseLock();
  }
}
