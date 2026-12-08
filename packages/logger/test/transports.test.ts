import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ConsoleTransport,
  createStructuredLogger,
  FileTransport,
  jsonFormat,
  LoggerConfigurationError,
  MemoryTransport,
  parseByteSize,
  prettyFormat,
  StreamTransport,
} from "../index.ts";
import { verifyLogTransportContract } from "../src/testing/contracts.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "sunx-logger-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

// 统一契约测试覆盖全部 4 种内置传输器。
verifyLogTransportContract("MemoryTransport", () => {
  const transport = new MemoryTransport();
  return {
    transport,
    readLines: () => transport.lines,
  };
});

verifyLogTransportContract("ConsoleTransport", () => {
  const lines: string[] = [];
  const sink = { write: (chunk: string) => lines.push(chunk.trimEnd()) };
  return {
    transport: new ConsoleTransport({ stdout: sink, stderr: sink }),
    readLines: () => lines,
  };
});

verifyLogTransportContract("StreamTransport (Web WritableStream)", () => {
  const lines: string[] = [];
  const stream = new WritableStream<string>({
    write(chunk) {
      lines.push(chunk.trimEnd());
    },
  });
  return {
    transport: new StreamTransport({ stream, ownsStream: true }),
    readLines: () => lines,
  };
});

verifyLogTransportContract("FileTransport", async () => {
  const dir = await makeTempDir();
  const filePath = join(dir, "contract.log");
  const transport = new FileTransport({ path: filePath, flushIntervalMs: 0 });
  return {
    transport,
    readLines: async () => {
      const content = await readFile(filePath, "utf8");
      return content.trim().split("\n").filter(Boolean);
    },
    cleanup: async () => {
      await rm(dir, { recursive: true, force: true });
    },
  };
});

describe("ConsoleTransport", () => {
  it("routes stdout/stderr by stderrLevels and supports custom console adapter", () => {
    const out: string[] = [];
    const err: string[] = [];
    const logger = createStructuredLogger({
      level: "debug",
      transports: [
        new ConsoleTransport({
          stdout: { write: (chunk) => out.push(chunk) },
          stderr: { write: (chunk) => err.push(chunk) },
          stderrLevels: ["warn", "error"],
          format: prettyFormat({ colors: false, timestampFormat: "none" }),
        }),
      ],
    });

    logger.info("hello stdout");
    logger.warn("hello stderr warn");
    logger.error("hello stderr error");

    expect(out.length).toBe(1);
    expect(out[0]).toContain("hello stdout\n");
    expect(err.length).toBe(2);
    expect(err[0]).toContain("hello stderr warn\n");
    expect(err[1]).toContain("hello stderr error\n");

    const consoleCalls: Array<readonly [string, string]> = [];
    const customConsole = {
      debug: (msg: string) => consoleCalls.push(["debug", msg]),
      info: (msg: string) => consoleCalls.push(["info", msg]),
      warn: (msg: string) => consoleCalls.push(["warn", msg]),
      error: (msg: string) => consoleCalls.push(["error", msg]),
    };
    const consoleLogger = createStructuredLogger({
      level: "debug",
      transports: [new ConsoleTransport({ console: customConsole })],
    });
    consoleLogger.debug("via console");
    expect(consoleCalls.length).toBe(1);
    expect(consoleCalls[0]![0]).toBe("debug");
  });
});

describe("StreamTransport", () => {
  it("supports Node writable streams with ownsStream=false/true and UTF-8 Web streams", async () => {
    let closed = false;
    let flushed = false;
    const chunks: string[] = [];
    const nodeStream = {
      write(chunk: string | Uint8Array) {
        chunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
      },
      flush() {
        flushed = true;
      },
      end() {
        closed = true;
      },
    };

    const transport = new StreamTransport({ stream: nodeStream, ownsStream: false });
    const logger = createStructuredLogger({ transports: [transport] });
    logger.info("node line");
    await logger.flush();
    expect(flushed).toBe(true);
    await logger.close();
    // ownsStream 默认 false，不越权关闭外部流。
    expect(closed).toBe(false);
    expect(chunks.length).toBe(1);

    // ownsStream: true 关闭底层流（支持 end() 返回 Promise 与 close() 两种形态）。
    const asyncEndStream = {
      write() {},
      end: () => Promise.resolve(),
    };
    const ownedAsync = new StreamTransport({ stream: asyncEndStream, ownsStream: true });
    await ownedAsync.close();

    let closeMethodCalled = false;
    const closeStream = {
      write() {},
      close() {
        closeMethodCalled = true;
      },
    };
    const ownedClose = new StreamTransport({ stream: closeStream, ownsStream: true });
    await ownedClose.close();
    expect(closeMethodCalled).toBe(true);

    const ownedTransport = new StreamTransport({ stream: nodeStream, ownsStream: true });
    await ownedTransport.close();
    expect(closed).toBe(true);

    // Web WritableStream + encodeUtf8。
    const bytes: Uint8Array[] = [];
    const webStream = new WritableStream<Uint8Array>({
      write(chunk) {
        bytes.push(chunk);
      },
    });
    const utf8Transport = new StreamTransport({
      stream: webStream,
      encodeUtf8: true,
      ownsStream: false,
    });
    const webLogger = createStructuredLogger({ transports: [utf8Transport] });
    webLogger.info("utf8 你好");
    await webLogger.close();
    expect(bytes.length).toBe(1);
    expect(new TextDecoder().decode(bytes[0])).toContain("utf8 你好");

    expect(() => new StreamTransport({ stream: null as never })).toThrow(LoggerConfigurationError);
    expect(() => new StreamTransport({ stream: {} as never })).toThrow(LoggerConfigurationError);
  });
});

describe("MemoryTransport", () => {
  it("enforces maxEntries ring buffer and provides filter helpers", () => {
    expect(() => new MemoryTransport({ maxEntries: 0 })).toThrow(LoggerConfigurationError);
    const memory = new MemoryTransport({ maxEntries: 2 });
    const logger = createStructuredLogger({ level: "debug", transports: [memory] });

    logger.debug("first", { event: "e.1" });
    logger.info("second", { event: "e.2" });
    logger.warn("third", { event: "e.3" });

    expect(memory.size).toBe(2);
    expect(memory.records.length).toBe(2);
    expect(memory.entries.map((e) => e.message)).toEqual(["second", "third"]);
    expect(memory.findByEvent("e.2").length).toBe(1);
    expect(memory.findByLevel("warn").length).toBe(1);
    memory.clear();
    expect(memory.size).toBe(0);
  });
});

describe("FileTransport rotation, append safety, and maxFiles pruning", () => {
  it("parses byte sizes and rejects invalid configuration", () => {
    expect(parseByteSize(512)).toBe(512);
    expect(parseByteSize("10b")).toBe(10);
    expect(parseByteSize("2KB")).toBe(2048);
    expect(parseByteSize("1.5mb")).toBe(Math.floor(1.5 * 1024 * 1024));
    expect(parseByteSize("1gb")).toBe(1024 * 1024 * 1024);

    expect(() => parseByteSize(0)).toThrow(LoggerConfigurationError);
    expect(() => parseByteSize("0mb")).toThrow(LoggerConfigurationError);
    expect(() => parseByteSize("10tb" as never)).toThrow(LoggerConfigurationError);
    expect(() => new FileTransport({ path: "  " })).toThrow(LoggerConfigurationError);
    expect(() => new FileTransport({ path: "a.log", highWaterMark: 0 })).toThrow(
      LoggerConfigurationError,
    );
    expect(
      () => new FileTransport({ path: "a.log", highWaterMark: 100, maxBufferBytes: 50 }),
    ).toThrow(LoggerConfigurationError);
    expect(() => new FileTransport({ path: "a.log", flushIntervalMs: -1 })).toThrow(
      LoggerConfigurationError,
    );
    expect(() => new FileTransport({ path: "a.log", rotate: { maxFiles: 0 } })).toThrow(
      LoggerConfigurationError,
    );
    expect(
      () => new FileTransport({ path: "a.log", rotate: { timezone: "mars" as never } }),
    ).toThrow(LoggerConfigurationError);
  });

  it("appends to existing log file on restart without truncating", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "sub", "app.log");

    const t1 = new FileTransport({ path: filePath, flushIntervalMs: 0 });
    const l1 = createStructuredLogger({ transports: [t1] });
    l1.info("run-1");
    await l1.close();

    const t2 = new FileTransport({ path: filePath, flushIntervalMs: 0 });
    const l2 = createStructuredLogger({ transports: [t2] });
    l2.info("run-2");
    await l2.close();

    const lines = (await readFile(filePath, "utf8")).trim().split("\n");
    expect(lines.length).toBe(2);
    expect(JSON.parse(lines[0]!).message).toBe("run-1");
    expect(JSON.parse(lines[1]!).message).toBe("run-2");
  });

  it("rotates by maxSize and prunes old archives according to maxFiles without touching unrelated files", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "app.log");
    const unrelatedFile = join(dir, "README.txt");
    await writeFile(unrelatedFile, "keep me", "utf8");

    let clockMs = Date.UTC(2026, 11, 7, 10, 0, 0);
    const transport = new FileTransport({
      path: filePath,
      flushIntervalMs: 0,
      now: () => {
        clockMs += 10;
        return clockMs;
      },
      rotate: {
        maxSize: "180b",
        timezone: "utc",
        maxFiles: 2,
      },
    });
    const logger = createStructuredLogger({ format: jsonFormat(), transports: [transport] });

    for (let i = 0; i < 12; i++) {
      logger.info(`message-${i}`, { event: "rotate.size", seq: i, padding: "x".repeat(30) });
    }
    // 直接调用 close() 同时验证在关闭排空期发生最后一次轮转也能安全完成并释放 Windows 句柄。
    await logger.close();

    const files = (await readdir(dir)).sort();
    expect(files).toContain("README.txt");
    expect(files).toContain("app.log");

    const archives = files.filter((f) => f !== "README.txt" && f !== "app.log");
    expect(archives.length).toBe(2);

    // 验证活跃文件与保留归档内每行均为完整合法 JSON。
    for (const file of ["app.log", ...archives]) {
      const text = await readFile(join(dir, file), "utf8");
      const rows = text.trim().split("\n").filter(Boolean);
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        expect(() => JSON.parse(row)).not.toThrow();
      }
    }
  });

  it("rotates daily across midnight and rotates stale pre-existing file on startup", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "service.log");

    // 预置前一天（2026-12-06）的存量日志文件。
    await writeFile(filePath, '{"message":"yesterday"}\n', "utf8");
    const yesterday = new Date(Date.UTC(2026, 11, 6, 23, 50, 0));
    await utimes(filePath, yesterday, yesterday);

    let nowMs = Date.UTC(2026, 11, 7, 8, 0, 0);
    const transport = new FileTransport({
      path: filePath,
      flushIntervalMs: 0,
      now: () => nowMs,
      rotate: { daily: true, timezone: "utc", maxFiles: 5 },
    });
    const logger = createStructuredLogger({ transports: [transport] });

    // 启动首条日志触发昨日存量文件自动归档。
    logger.info("day-1");
    await logger.flush();

    // 跨过午夜到 2026-12-08。
    nowMs = Date.UTC(2026, 11, 8, 0, 5, 0);
    logger.info("day-2");
    await logger.close();

    const files = (await readdir(dir)).sort();
    expect(files).toContain("service.2026-12-06.log");
    expect(files).toContain("service.2026-12-07.log");
    expect(files).toContain("service.log");

    expect(await readFile(join(dir, "service.2026-12-06.log"), "utf8")).toContain("yesterday");
    expect(await readFile(join(dir, "service.2026-12-07.log"), "utf8")).toContain("day-1");
    expect(await readFile(filePath, "utf8")).toContain("day-2");
  });

  it("enforces maxBufferBytes backpressure without throwing", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "bp.log");
    const errors: unknown[] = [];
    const transport = new FileTransport({
      path: filePath,
      highWaterMark: 32,
      maxBufferBytes: 64,
      flushIntervalMs: 0,
      onError: (err) => errors.push(err),
    });

    const logger = createStructuredLogger({ transports: [transport] });
    logger.info("a".repeat(120));
    expect(transport.droppedCount).toBe(1);
    expect(errors.length).toBe(1);
    expect(transport.filePath).toBe(filePath);
    await logger.close();
  });

  it("supports periodic flushIntervalMs, local timezone daily rotation, highWaterMark drain, and write failure reporting", async () => {
    const dir = await makeTempDir();
    const localPath = join(dir, "local.log");
    let localNow = new Date(2026, 11, 7, 23, 59, 0).getTime();
    const localTransport = new FileTransport({
      path: localPath,
      highWaterMark: 32,
      flushIntervalMs: 15,
      now: () => localNow,
      rotate: { daily: true, timezone: "local", maxSize: "100b", maxFiles: 3 },
      onError: () => {
        throw new Error("ignored callback error");
      },
    });
    const localLogger = createStructuredLogger({ transports: [localTransport] });
    localLogger.info("local-1", { pad: "x".repeat(40) });
    await Bun.sleep(25);
    localNow = new Date(2026, 11, 8, 0, 1, 0).getTime();
    localLogger.info("local-2", { pad: "y".repeat(40) });
    await localLogger.flush();
    await localLogger.close();

    const files = await readdir(dir);
    expect(files.some((f) => f.startsWith("local.2026-12-07"))).toBe(true);

    // 指向目录而非文件时，flush() 应将底层 I/O 异常包装为 LoggerTransportError 并回调 onError。
    const ioErrors: unknown[] = [];
    const badFile = new FileTransport({
      path: dir,
      flushIntervalMs: 0,
      onError: (err) => ioErrors.push(err),
    });
    const badLogger = createStructuredLogger({ transports: [badFile] });
    badLogger.info("cannot write to directory");
    await expect(badLogger.flush()).rejects.toThrow();
    await badLogger.close().catch(() => {});
  });

  it("caches midnight boundary for daily rotation, skips now() on non-daily write(), and initializes sequence from existing archives", async () => {
    // 1. 非 daily 模式热路径 write() 不调用 now()，仅在实际按大小轮转时读取时间。
    const dir1 = await makeTempDir();
    let nonDailyClockCalls = 0;
    const nonDailyTransport = new FileTransport({
      path: join(dir1, "fast.log"),
      flushIntervalMs: 0,
      now: () => {
        nonDailyClockCalls++;
        return Date.UTC(2026, 11, 7, 12, 0, 0) + nonDailyClockCalls;
      },
      rotate: { maxSize: "10mb", timezone: "utc" },
    });
    const nonDailyLogger = createStructuredLogger({ transports: [nonDailyTransport] });
    for (let i = 0; i < 10; i++) {
      nonDailyLogger.info(`line-${i}`);
    }
    await nonDailyLogger.close();
    expect(nonDailyClockCalls).toBe(0);

    // 2. daily 模式缓存午夜边界：同日多条写入不重复切分，跨过午夜精确归档，再跨一天继续精确归档。
    const dir2 = await makeTempDir();
    const dailyPath = join(dir2, "midnight.log");
    let nowMs = Date.UTC(2026, 11, 7, 23, 59, 59, 500);
    const dailyTransport = new FileTransport({
      path: dailyPath,
      flushIntervalMs: 0,
      now: () => nowMs,
      rotate: { daily: true, timezone: "utc", maxFiles: 5 },
    });
    const dailyLogger = createStructuredLogger({ transports: [dailyTransport] });
    dailyLogger.info("before-midnight-1");
    nowMs = Date.UTC(2026, 11, 7, 23, 59, 59, 999);
    dailyLogger.info("before-midnight-2");
    await dailyLogger.flush();

    // 恰好落在次日 00:00:00.000 边界。
    nowMs = Date.UTC(2026, 11, 8, 0, 0, 0, 0);
    dailyLogger.info("at-midnight");
    nowMs = Date.UTC(2026, 11, 8, 12, 0, 0, 0);
    dailyLogger.info("midday-day2");
    await dailyLogger.flush();

    // 再次跨到第 3 天。
    nowMs = Date.UTC(2026, 11, 9, 0, 0, 1, 0);
    dailyLogger.info("day-3");
    await dailyLogger.close();

    const dailyFiles = (await readdir(dir2)).sort();
    expect(dailyFiles).toEqual([
      "midnight.2026-12-07.log",
      "midnight.2026-12-08.log",
      "midnight.log",
    ]);
    expect(await readFile(join(dir2, "midnight.2026-12-07.log"), "utf8")).toContain(
      "before-midnight-2",
    );
    expect(await readFile(join(dir2, "midnight.2026-12-08.log"), "utf8")).toContain("midday-day2");
    expect(await readFile(dailyPath, "utf8")).toContain("day-3");

    // 3. 重启后自动从已有归档文件名初始化 #rotationSequence，直接跳至 maxSeq + 1。
    const dir3 = await makeTempDir();
    const seqPath = join(dir3, "seq.log");
    await writeFile(join(dir3, "seq.2026-12-07.1.log"), "old1\n", "utf8");
    await writeFile(join(dir3, "seq.2026-12-07.2.log"), "old2\n", "utf8");
    await writeFile(join(dir3, "seq.2026-12-07.10.log"), "old10\n", "utf8");
    await writeFile(join(dir3, "seq.2026-12-07.log"), "primary\n", "utf8");

    const seqTransport = new FileTransport({
      path: seqPath,
      flushIntervalMs: 0,
      now: () => Date.UTC(2026, 11, 7, 15, 0, 0),
      rotate: { daily: true, maxSize: "80b", timezone: "utc" },
    });
    const seqLogger = createStructuredLogger({ transports: [seqTransport] });
    seqLogger.info("first-chunk", { pad: "a".repeat(50) });
    seqLogger.info("second-chunk", { pad: "b".repeat(50) });
    await seqLogger.close();

    const seqFiles = (await readdir(dir3)).sort();
    expect(seqFiles).toContain("seq.2026-12-07.11.log");
    expect(seqFiles).not.toContain("seq.2026-12-07.3.log");

    // 4. 0 字节昨日存量文件启动直接切换至今日日期窗口，非 daily local 时区按大小轮转与并发 close() 幂等。
    const dir4 = await makeTempDir();
    const emptyStalePath = join(dir4, "stale.log");
    await writeFile(emptyStalePath, "", "utf8");
    const oldDay = new Date(Date.UTC(2026, 11, 5, 10, 0, 0));
    await utimes(emptyStalePath, oldDay, oldDay);
    const staleTransport = new FileTransport({
      path: emptyStalePath,
      flushIntervalMs: 0,
      now: () => Date.UTC(2026, 11, 7, 10, 0, 0, 5),
      rotate: { daily: true, timezone: "utc" },
    });
    const staleLogger = createStructuredLogger({ transports: [staleTransport] });
    staleLogger.info("fresh-day");
    await Promise.all([staleTransport.close(), staleTransport.close()]);
    expect(await readdir(dir4)).toEqual(["stale.log"]);

    const dir5 = await makeTempDir();
    const localSizePath = join(dir5, "localsize.log");
    let localTs = new Date(2026, 11, 7, 10, 0, 0, 5).getTime();
    const localSizeTransport = new FileTransport({
      path: localSizePath,
      flushIntervalMs: 0,
      now: () => {
        localTs += 1;
        return localTs;
      },
      rotate: { maxSize: "80b", timezone: "local" },
    });
    const localSizeLogger = createStructuredLogger({ transports: [localSizeTransport] });
    localSizeLogger.info("s1", { pad: "x".repeat(50) });
    localSizeLogger.info("s2", { pad: "y".repeat(50) });
    await localSizeLogger.close();
    expect((await readdir(dir5)).length).toBeGreaterThanOrEqual(2);
  });
});
