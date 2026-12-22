import { close as closeFs, open as openFs, write as writeFs } from "node:fs";
import type { FileHandle } from "node:fs/promises";

export interface PendingChunk {
  readonly data: Uint8Array;
  readonly bytes: number;
  readonly timestampMs: number;
}

export function concatChunks(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export function openAppendFd(filePath: string): Promise<number> {
  return new Promise<number>((res, rej) => {
    openFs(filePath, "a", (err, fd) => {
      if (err) rej(err);
      else res(fd);
    });
  });
}

export function closeFd(fd: number): Promise<void> {
  return new Promise<void>((res, rej) => {
    closeFs(fd, (err) => {
      if (err) rej(err);
      else res();
    });
  });
}

export function writeFdString(fd: number, str: string): Promise<number> {
  return new Promise<number>((res, rej) => {
    writeFs(fd, str, null, "utf8", (err, written) => {
      if (err) rej(err);
      else if (written <= 0) rej(new Error("Short write returned 0 bytes written."));
      else res(written);
    });
  });
}

export function writeFdBuffer(fd: number, data: Uint8Array): Promise<void> {
  return new Promise<void>((res, rej) => {
    let offset = 0;
    const step = (): void => {
      writeFs(fd, data, offset, data.byteLength - offset, null, (err, written) => {
        if (err) {
          rej(err);
          return;
        }
        if (written <= 0) {
          rej(new Error("Short write returned 0 bytes written."));
          return;
        }
        offset += written;
        if (offset < data.byteLength) step();
        else res();
      });
    };
    step();
  });
}

export async function writeAll(handle: FileHandle, data: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < data.byteLength) {
    const { bytesWritten } = await handle.write(data, offset, data.byteLength - offset);
    if (bytesWritten <= 0) {
      throw new Error("Short write returned 0 bytes written.");
    }
    offset += bytesWritten;
  }
}
