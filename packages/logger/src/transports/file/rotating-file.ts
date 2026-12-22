import { mkdir, open, readdir, rename, stat, unlink, type FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";
import { openAppendFd, closeFd } from "./io.ts";
import { type DayWindow, computeDayWindow, formatTimestampToken, fileExists } from "./rotation.ts";

interface RotatingFileHost {
  readonly filePath: string;
  readonly dirPath: string;
  readonly baseName: string;
  readonly extName: string;
  readonly archivePattern: RegExp;
  readonly archiveSequencePattern: RegExp;
  readonly daily: boolean;
  readonly useRope: boolean;
  readonly timezone: "local" | "utc";
  readonly maxFiles: number | undefined;
  readonly mkdir: boolean;
  readonly isClosed: () => boolean;
}

export class RotatingFile {
  constructor(private readonly host: RotatingFileHost) {}

  handle: FileHandle | undefined;
  fd: number | undefined;
  #dirEnsured = false;
  #initialized = false;
  currentFileBytes = 0;
  currentDateKey: string | undefined;
  currentDayStartMs = 0;
  nextDayBoundaryMs = 0;
  #rotationSequence = 0;
  #sequenceInitialized = false;

  applyDayWindow(window: DayWindow): void {
    this.currentDateKey = window.dateKey;
    this.currentDayStartMs = window.startMs;
    this.nextDayBoundaryMs = window.nextBoundaryMs;
  }

  async ensureOpenFd(): Promise<void> {
    if (this.fd !== undefined) return;
    this.#initialized = true;
    try {
      this.fd = await openAppendFd(this.host.filePath);
      this.#dirEnsured = true;
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (this.host.mkdir && !this.#dirEnsured && code === "ENOENT") {
        await mkdir(this.host.dirPath, { recursive: true });
        this.#dirEnsured = true;
        this.fd = await openAppendFd(this.host.filePath);
        return;
      }
      throw error;
    }
  }

  async ensureOpen(nowMs: number): Promise<void> {
    if (this.handle) return;

    // 无轮转模式跳过 stat() 与预 mkdir()：直接 open("a")，仅在目录不存在（ENOENT）时创建并重试。
    if (this.host.useRope) {
      this.#initialized = true;
      try {
        this.handle = await open(this.host.filePath, "a");
        this.#dirEnsured = true;
        return;
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        if (this.host.mkdir && !this.#dirEnsured && code === "ENOENT") {
          await mkdir(this.host.dirPath, { recursive: true });
          this.#dirEnsured = true;
          this.handle = await open(this.host.filePath, "a");
          return;
        }
        throw error;
      }
    }

    if (this.host.mkdir && !this.#dirEnsured) {
      await mkdir(this.host.dirPath, { recursive: true });
      this.#dirEnsured = true;
    }

    if (!this.#initialized) {
      this.#initialized = true;
      try {
        const existing = await stat(this.host.filePath);
        this.currentFileBytes = existing.size;
        if (this.host.daily) {
          const existingWindow = computeDayWindow(existing.mtimeMs, this.host.timezone);
          const todayWindow = computeDayWindow(nowMs, this.host.timezone);
          this.applyDayWindow(existingWindow);
          // 进程启动时若存量活跃文件属于前一天，先归档再追加今日日志。
          if (existing.size > 0 && existingWindow.dateKey !== todayWindow.dateKey) {
            await this.rotateActiveFile("daily", existingWindow.dateKey, nowMs);
            this.applyDayWindow(todayWindow);
          } else if (existingWindow.dateKey !== todayWindow.dateKey) {
            this.applyDayWindow(todayWindow);
          }
        }
      } catch {
        this.currentFileBytes = 0;
        if (this.host.daily) {
          this.applyDayWindow(computeDayWindow(nowMs, this.host.timezone));
        }
      }
    } else if (this.host.daily && this.currentDateKey === undefined) {
      this.applyDayWindow(computeDayWindow(nowMs, this.host.timezone));
    }

    // 以追加模式打开（若启动跨天轮转已打开句柄则直接复用，防止句柄泄漏）。
    if (!this.handle) {
      this.handle = await open(this.host.filePath, "a");
    }
  }

  async closeHandle(): Promise<void> {
    const fd = this.fd;
    if (fd !== undefined) {
      this.fd = undefined;
      await closeFd(fd);
    }
    const handle = this.handle;
    if (!handle) return;
    this.handle = undefined;
    await handle.close();
  }

  /**
   * 执行安全轮转：先关闭活跃句柄（确保 Windows 上 `rename` 不受文件锁阻断），
   * 重命名为不冲突的归档文件，按 `maxFiles` 清理旧归档，再重新打开新活跃文件。
   */
  async rotateActiveFile(
    reason: "daily" | "size",
    dateKey: string,
    timestampMs: number,
  ): Promise<void> {
    await this.closeHandle();

    if (await fileExists(this.host.filePath)) {
      const archivePath = await this.#allocateArchivePath(reason, dateKey, timestampMs);
      await rename(this.host.filePath, archivePath);
    }

    this.currentFileBytes = 0;

    if (this.host.maxFiles !== undefined) {
      await this.#pruneArchives();
    }

    if (!this.host.isClosed()) {
      this.handle = await open(this.host.filePath, "a");
    }
  }

  /** 首次按序号归档前扫描目录内已有历史归档最大序号，避免重启后线性 `stat()` 探测 `1..N`。 */
  async #initRotationSequence(): Promise<void> {
    if (this.#sequenceInitialized) return;
    this.#sequenceInitialized = true;
    try {
      const entries = await readdir(this.host.dirPath);
      let maxSeq = this.#rotationSequence;
      for (let i = 0; i < entries.length; i++) {
        const match = this.host.archiveSequencePattern.exec(entries[i]!);
        if (!match) continue;
        const seq = Number(match[1]);
        if (Number.isSafeInteger(seq) && seq > maxSeq) {
          maxSeq = seq;
        }
      }
      this.#rotationSequence = maxSeq;
    } catch {
      // 目录读取失败时回退从当前序号递增，并依赖 fileExists 防止覆盖。
    }
  }

  async #allocateArchivePath(
    reason: "daily" | "size",
    dateKey: string,
    timestampMs: number,
  ): Promise<string> {
    if (reason === "daily") {
      const primary = join(
        this.host.dirPath,
        `${this.host.baseName}.${dateKey}${this.host.extName}`,
      );
      if (!(await fileExists(primary))) {
        return primary;
      }
    }

    await this.#initRotationSequence();

    const prefix = this.host.daily
      ? dateKey
      : formatTimestampToken(timestampMs, this.host.timezone);
    for (;;) {
      this.#rotationSequence++;
      const candidate = join(
        this.host.dirPath,
        `${this.host.baseName}.${prefix}.${this.#rotationSequence}${this.host.extName}`,
      );
      if (!(await fileExists(candidate))) {
        return candidate;
      }
    }
  }

  async #pruneArchives(): Promise<void> {
    if (this.host.maxFiles === undefined) return;
    const entries = await readdir(this.host.dirPath);
    const activeName = basename(this.host.filePath);
    const matched = entries.filter(
      (name) => name !== activeName && this.host.archivePattern.test(name),
    );
    if (matched.length <= this.host.maxFiles) return;

    const stats = await Promise.all(
      matched.map(async (name) => {
        const fullPath = join(this.host.dirPath, name);
        try {
          const info = await stat(fullPath);
          return { name, fullPath, mtimeMs: info.mtimeMs };
        } catch {
          return undefined;
        }
      }),
    );

    const valid = stats.filter(
      (item): item is { name: string; fullPath: string; mtimeMs: number } => item !== undefined,
    );
    // 按修改时间升序排序，同一毫秒内按序号/文件名升序（最旧在前）。
    valid.sort((a, b) => {
      if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs - b.mtimeMs;
      return a.name.localeCompare(b.name, "en", { numeric: true });
    });

    const excess = valid.length - this.host.maxFiles;
    for (let i = 0; i < excess; i++) {
      try {
        await unlink(valid[i]!.fullPath);
      } catch {
        // 并发清理时文件可能已被移除，忽略即可。
      }
    }
  }
}
