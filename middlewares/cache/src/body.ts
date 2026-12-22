// @sunxjs/transform-ignore
type BoundedReadResult =
  | { readonly overflow: false; readonly bytes: Uint8Array }
  | { readonly overflow: true; readonly stream: ReadableStream<Uint8Array> };

export async function readBodyWithinLimit(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<BoundedReadResult> {
  if (body === null) return { overflow: false, bytes: new Uint8Array(0) };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      chunks.push(value);
      if (total > maxBytes) {
        // Overflow: seamlessly pass through buffered prefix chunks + remaining stream without losing bytes
        const passthrough = new ReadableStream<Uint8Array>({
          start(controller) {
            for (let i = 0; i < chunks.length; i++) {
              controller.enqueue(chunks[i]!);
            }
            chunks.length = 0;
          },
          async pull(controller) {
            const nextChunk = await reader.read();
            if (nextChunk.done) {
              reader.releaseLock();
              controller.close();
            } else {
              controller.enqueue(nextChunk.value);
            }
          },
          async cancel(reason) {
            try {
              await reader.cancel(reason);
            } finally {
              reader.releaseLock();
            }
          },
        });
        return { overflow: true, stream: passthrough };
      }
    }
  } catch (err) {
    reader.releaseLock();
    throw err;
  }

  reader.releaseLock();
  if (chunks.length === 0) return { overflow: false, bytes: new Uint8Array(0) };
  if (chunks.length === 1) return { overflow: false, bytes: chunks[0]! };
  const merged = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i]!;
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return { overflow: false, bytes: merged };
}
