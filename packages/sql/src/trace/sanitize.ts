import { isPositiveInteger, isString } from "@sunxjs/core/internal";
import { SqlConfigurationError } from "../errors.ts";

export const DEFAULT_MAX_STATEMENT_LENGTH = 1024;

function isIdentifierChar(ch: number): boolean {
  return (
    (ch >= 48 && ch <= 57) || // 0-9
    (ch >= 65 && ch <= 90) || // A-Z
    (ch >= 97 && ch <= 122) || // a-z
    ch === 95 || // _
    ch === 36 // $
  );
}

function isDigit(ch: number): boolean {
  return ch >= 48 && ch <= 57;
}

function isWhitespace(ch: number): boolean {
  return ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 12 || ch === 11;
}

function matchDollarTag(sql: string, start: number): string | undefined {
  if (sql.charCodeAt(start) !== 36) return undefined;
  let i = start + 1;
  if (i < sql.length && sql.charCodeAt(i) === 36) return "$$";
  if (i >= sql.length) return undefined;
  const first = sql.charCodeAt(i);
  const validFirst =
    (first >= 65 && first <= 90) || (first >= 97 && first <= 122) || first === 95 || first >= 128;
  if (!validFirst) return undefined;
  i += 1;
  while (i < sql.length) {
    const ch = sql.charCodeAt(i);
    if (ch === 36) {
      return sql.slice(start, i + 1);
    }
    if (!isIdentifierChar(ch) && ch < 128) return undefined;
    i += 1;
  }
  return undefined;
}

function truncateStatement(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  if (maxLength <= 3) return text.slice(0, maxLength);
  return `${text.slice(0, maxLength - 3)}...`;
}

/**
 * 脱敏 SQL 文本：移除注释、将字符串/美元引用字面量替换为 `'?'`、将独立数字字面量替换为 `?`，
 * 同时保留双引号/反引号标识符并折叠空白字符，避免在日志或追踪中泄露敏感参数。
 */
export function sanitizeSql(query: string, maxLength = DEFAULT_MAX_STATEMENT_LENGTH): string {
  if (!isString(query)) return "";
  if (!isPositiveInteger(maxLength)) {
    throw new SqlConfigurationError("sanitizeSql maxLength must be a positive integer.");
  }

  let out = "";
  let pendingSpace = false;
  let i = 0;
  const len = query.length;

  const pushSpace = (): void => {
    if (out.length > 0) pendingSpace = true;
  };

  const pushText = (text: string): void => {
    if (pendingSpace) {
      out += " ";
      pendingSpace = false;
    }
    out += text;
  };

  while (i < len) {
    const ch = query.charCodeAt(i);
    const next = i + 1 < len ? query.charCodeAt(i + 1) : -1;

    // 空白折叠
    if (isWhitespace(ch)) {
      pushSpace();
      i += 1;
      continue;
    }

    // 单行注释 -- ...
    if (ch === 45 && next === 45) {
      i += 2;
      while (i < len && query.charCodeAt(i) !== 10) i += 1;
      pushSpace();
      continue;
    }

    // 块注释 /* ... */
    if (ch === 47 && next === 42) {
      i += 2;
      while (i + 1 < len && !(query.charCodeAt(i) === 42 && query.charCodeAt(i + 1) === 47)) {
        i += 1;
      }
      i = i + 1 < len ? i + 2 : len;
      pushSpace();
      continue;
    }

    // 单引号字符串字面量 '...'
    if (ch === 39) {
      i += 1;
      while (i < len) {
        const cur = query.charCodeAt(i);
        if (cur === 92 && i + 1 < len) {
          i += 2;
          continue;
        }
        if (cur === 39) {
          if (i + 1 < len && query.charCodeAt(i + 1) === 39) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      pushText("'?'");
      continue;
    }

    // 双引号 / 反引号标识符，原样保留
    if (ch === 34 || ch === 96) {
      const quote = ch;
      const start = i;
      i += 1;
      while (i < len) {
        const cur = query.charCodeAt(i);
        if (cur === quote) {
          if (i + 1 < len && query.charCodeAt(i + 1) === quote) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      pushText(query.slice(start, i));
      continue;
    }

    // PostgreSQL 美元引用字符串 $$...$$ / $tag$...$tag$
    if (ch === 36) {
      const tag = matchDollarTag(query, i);
      if (tag !== undefined) {
        const closeIdx = query.indexOf(tag, i + tag.length);
        i = closeIdx === -1 ? len : closeIdx + tag.length;
        pushText("'?'");
        continue;
      }
    }

    // 独立数字字面量（不紧跟标识符字符之后）
    const prev = i > 0 ? query.charCodeAt(i - 1) : -1;
    if (isDigit(ch) && !isIdentifierChar(prev)) {
      i += 1;
      if (ch === 48 && i < len && (query.charCodeAt(i) === 120 || query.charCodeAt(i) === 88)) {
        i += 1;
        while (i < len && isIdentifierChar(query.charCodeAt(i))) i += 1;
      } else {
        while (i < len && isDigit(query.charCodeAt(i))) i += 1;
        if (
          i < len &&
          query.charCodeAt(i) === 46 &&
          i + 1 < len &&
          isDigit(query.charCodeAt(i + 1))
        ) {
          i += 1;
          while (i < len && isDigit(query.charCodeAt(i))) i += 1;
        }
        if (i < len && (query.charCodeAt(i) === 101 || query.charCodeAt(i) === 69)) {
          let exp = i + 1;
          if (exp < len && (query.charCodeAt(exp) === 43 || query.charCodeAt(exp) === 45)) {
            exp += 1;
          }
          if (exp < len && isDigit(query.charCodeAt(exp))) {
            i = exp + 1;
            while (i < len && isDigit(query.charCodeAt(i))) i += 1;
          }
        }
      }
      pushText("?");
      continue;
    }

    pushText(query[i]!);
    i += 1;
  }

  return truncateStatement(out, maxLength);
}
