import { stat } from "node:fs/promises";

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

function pad3(value: number): string {
  if (value < 10) return `00${value}`;
  if (value < 100) return `0${value}`;
  return String(value);
}

export interface DayWindow {
  readonly dateKey: string;
  readonly startMs: number;
  readonly nextBoundaryMs: number;
}

/** 格式化日期键 `YYYY-MM-DD`。 */
export function formatDateKey(timestampMs: number, timezone: "local" | "utc"): string {
  const date = new Date(timestampMs);
  if (timezone === "utc") {
    return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
  }
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** 计算指定时间戳所在自然日的起止边界（`startMs <= ts < nextBoundaryMs`）与日期键，避免热路径逐条格式化日期。 */
export function computeDayWindow(timestampMs: number, timezone: "local" | "utc"): DayWindow {
  const date = new Date(timestampMs);
  if (timezone === "utc") {
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth();
    const day = date.getUTCDate();
    return {
      dateKey: `${year}-${pad2(month + 1)}-${pad2(day)}`,
      startMs: Date.UTC(year, month, day),
      nextBoundaryMs: Date.UTC(year, month, day + 1),
    };
  }
  const year = date.getFullYear();
  const month = date.getMonth();
  const day = date.getDate();
  return {
    dateKey: `${year}-${pad2(month + 1)}-${pad2(day)}`,
    startMs: new Date(year, month, day, 0, 0, 0, 0).getTime(),
    nextBoundaryMs: new Date(year, month, day + 1, 0, 0, 0, 0).getTime(),
  };
}

/** 格式化包含毫秒的时间戳标记 `YYYY-MM-DDTHH-MM-SS-mmm`（文件名安全，无冒号）。 */
export function formatTimestampToken(timestampMs: number, timezone: "local" | "utc"): string {
  const date = new Date(timestampMs);
  if (timezone === "utc") {
    return `${formatDateKey(timestampMs, "utc")}T${pad2(date.getUTCHours())}-${pad2(date.getUTCMinutes())}-${pad2(date.getUTCSeconds())}-${pad3(date.getUTCMilliseconds())}`;
  }
  return `${formatDateKey(timestampMs, "local")}T${pad2(date.getHours())}-${pad2(date.getMinutes())}-${pad2(date.getSeconds())}-${pad3(date.getMilliseconds())}`;
}

/** 检查文件是否存在。 */
export async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath);
    return true;
  } catch {
    return false;
  }
}
