import { isUint8Array } from "@sunxjs/core/internal";

export function prependChunkStream(
  firstChunk: Uint8Array,
  reader: {
    read(): Promise<{ readonly done: boolean; readonly value?: Uint8Array }>;
    cancel(reason?: unknown): Promise<void>;
    releaseLock(): void;
  },
): ReadableStream<Uint8Array> {
  let sentFirst = false;
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    try {
      reader.releaseLock();
    } catch {
      // 忽略已释放状态。
    }
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (!sentFirst) {
          sentFirst = true;
          if (!isUint8Array(firstChunk)) {
            throw new TypeError("S3 stream yielded a non-Uint8Array chunk.");
          }
          if (firstChunk.byteLength > 0) {
            controller.enqueue(firstChunk);
            return;
          }
        }
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            release();
            controller.close();
            return;
          }
          if (value !== undefined) {
            if (!isUint8Array(value)) {
              throw new TypeError("S3 stream yielded a non-Uint8Array chunk.");
            }
            if (value.byteLength > 0) {
              controller.enqueue(value);
              return;
            }
          }
        }
      } catch (error) {
        release();
        throw error;
      }
    },
    async cancel(reason) {
      try {
        if (!released) {
          await reader.cancel(reason);
        }
      } finally {
        release();
      }
    },
  });
}
