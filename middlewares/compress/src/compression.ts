// @sunxjs/transform-ignore
import { brotliCompressSync, constants as zlibConstants } from "node:zlib";
import type { CompressionEncoding } from "./options.ts";
import { appendVaryAcceptEncoding, mutateVaryOnly, weakenEtag } from "./headers.ts";

function mergeChunks(chunks: readonly Uint8Array[], total: number): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i]!;
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function compressBufferSync(
  encoding: CompressionEncoding,
  data: Uint8Array,
  level: number | undefined,
): Uint8Array {
  const input = data as Uint8Array<ArrayBuffer>;
  switch (encoding) {
    case "zstd":
      return level !== undefined
        ? Bun.zstdCompressSync(input, { level })
        : Bun.zstdCompressSync(input);
    case "gzip":
      return level !== undefined
        ? Bun.gzipSync(input, { level: level as never })
        : Bun.gzipSync(input);
    case "deflate":
      return level !== undefined
        ? Bun.deflateSync(input, { level: level as never })
        : Bun.deflateSync(input);
    case "br":
      return new Uint8Array(
        level !== undefined
          ? brotliCompressSync(input, {
              params: { [zlibConstants.BROTLI_PARAM_QUALITY]: level },
            })
          : brotliCompressSync(input),
      );
  }
}

type StreamCompressionFormat = ConstructorParameters<typeof CompressionStream>[0];

function streamFormatFor(encoding: CompressionEncoding): StreamCompressionFormat {
  return (encoding === "br" ? "brotli" : encoding) as StreamCompressionFormat;
}

export async function compressBodyAsync(
  res: Response,
  encoding: CompressionEncoding,
  threshold: number,
  level: number | undefined,
): Promise<Response> {
  const body = res.body;
  if (!body) return mutateVaryOnly(res);

  const reader = body.getReader();
  const prefixChunks: Uint8Array[] = [];
  let accumulated = 0;
  let streamDone = false;

  try {
    while (accumulated < threshold || prefixChunks.length <= 1) {
      const { done, value } = await reader.read();
      if (done) {
        streamDone = true;
        break;
      }
      prefixChunks.push(value);
      accumulated += value.byteLength;
      // If we already passed threshold on chunk 2+, switch to streaming CompressionStream
      if (accumulated >= threshold && prefixChunks.length > 1) break;
    }
  } catch (err) {
    reader.releaseLock();
    throw err;
  }

  const headers = new Headers(res.headers);
  appendVaryAcceptEncoding(headers);

  if (streamDone) {
    reader.releaseLock();
    const full = mergeChunks(prefixChunks, accumulated);
    if (full.byteLength < threshold) {
      return new Response(full as Uint8Array<ArrayBuffer>, {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
    }
    const compressed = compressBufferSync(encoding, full, level);
    headers.set("content-encoding", encoding);
    headers.set("content-length", String(compressed.byteLength));
    weakenEtag(headers);
    return new Response(compressed as Uint8Array<ArrayBuffer>, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  }

  // True multi-chunk stream >= threshold: pipe through Bun 1.5 native CompressionStream
  const replay = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < prefixChunks.length; i++) {
        controller.enqueue(prefixChunks[i]!);
      }
    },
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        reader.releaseLock();
        controller.close();
      } else {
        controller.enqueue(value);
      }
    },
    cancel(reason) {
      const p = reader.cancel(reason);
      reader.releaseLock();
      return p;
    },
  });

  headers.set("content-encoding", encoding);
  headers.delete("content-length");
  weakenEtag(headers);
  const compressedStream = replay.pipeThrough(
    new CompressionStream(streamFormatFor(encoding)) as ReadableWritablePair<
      Uint8Array,
      Uint8Array
    >,
  );
  return new Response(compressedStream, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}
