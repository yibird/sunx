import { METADATA_KEY_LITERAL, TSX_EXT, hasIgnoreDirective } from "./source.ts";

const REQUIRES_AST = /\b(?:constructor|extends|declare)\b/;
const CLASS_EXPR_PREV_WORDS = new Set([
  "new",
  "return",
  "void",
  "typeof",
  "await",
  "yield",
  "case",
  "delete",
  "throw",
]);
const isIdentStart = (c: number) =>
  (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
const isIdentPart = (c: number) => isIdentStart(c) || (c >= 48 && c <= 57);

/**
 * 仅在完全无歧义的纯零参顶层类文件中跳过加载 `oxc-parser`（节省原生 `.node` 模块常驻内存与启动时间）。
 * 遇到任何 `constructor` / `extends` / `declare` / `.tsx` / 正则斜杠 / 模板插值 / 嵌套类 / 匿名类
 * 即刻返回 `undefined` 并无缝回落到完整 `oxc-parser` AST 转换。
 */
export function tryFastZeroDepTransform(source: string, path: string): string | undefined {
  if (hasIgnoreDirective(source)) return source;
  if (source.startsWith("\uFEFF") || source.startsWith("#!")) return undefined;
  if (TSX_EXT.test(path) || REQUIRES_AST.test(source)) return undefined;
  const len = source.length;
  let i = 0;
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  let prevChar = "";
  let prevWord = "";
  const classes: Array<{ name: string; end: number }> = [];

  const skipWsAndComments = (): boolean => {
    while (i < len) {
      const c = source.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11) {
        i++;
        continue;
      }
      if (c === 47 && i + 1 < len) {
        const n = source.charCodeAt(i + 1);
        if (n === 47) {
          i += 2;
          while (i < len && source.charCodeAt(i) !== 10) i++;
          continue;
        }
        if (n === 42) {
          i += 2;
          let closed = false;
          while (i + 1 < len) {
            if (source.charCodeAt(i) === 42 && source.charCodeAt(i + 1) === 47) {
              i += 2;
              closed = true;
              break;
            }
            i++;
          }
          if (!closed) return false;
          continue;
        }
      }
      break;
    }
    return true;
  };

  const skipString = (quote: number): boolean => {
    i++;
    while (i < len) {
      const c = source.charCodeAt(i);
      if (c === 92) {
        i += 2;
        continue;
      }
      if (quote === 96 && c === 36 && i + 1 < len && source.charCodeAt(i + 1) === 123) return false;
      if (quote !== 96 && (c === 10 || c === 13)) return false;
      i++;
      if (c === quote) return true;
    }
    return false;
  };

  while (i < len) {
    if (!skipWsAndComments()) return undefined;
    if (i >= len) break;
    const c = source.charCodeAt(i);
    if (c === 34 || c === 39 || c === 96) {
      if (!skipString(c)) return undefined;
      prevChar = '"';
      prevWord = "";
      continue;
    }
    if (c === 47) return undefined; // bare `/` may start a regex literal; defer to oxc-parser
    if (isIdentStart(c)) {
      const start = i;
      i++;
      while (i < len && isIdentPart(source.charCodeAt(i))) i++;
      const word = source.slice(start, i);
      if (word === "class") {
        if (
          brace !== 0 ||
          paren !== 0 ||
          bracket !== 0 ||
          prevChar === "." ||
          prevChar === "=" ||
          prevChar === "(" ||
          prevChar === "," ||
          prevChar === ":" ||
          prevChar === "?" ||
          prevChar === "[" ||
          CLASS_EXPR_PREV_WORDS.has(prevWord)
        ) {
          return undefined;
        }
        if (!skipWsAndComments() || i >= len || !isIdentStart(source.charCodeAt(i)))
          return undefined;
        const nameStart = i;
        i++;
        while (i < len && isIdentPart(source.charCodeAt(i))) i++;
        const name = source.slice(nameStart, i);
        // Scan class header until opening `{` at depth 0
        let angle = 0;
        while (i < len) {
          if (!skipWsAndComments()) return undefined;
          if (i >= len) return undefined;
          const hc = source.charCodeAt(i);
          if (hc === 34 || hc === 39 || hc === 96) {
            if (!skipString(hc)) return undefined;
            continue;
          }
          if (hc === 47) return undefined;
          if (hc === 60) {
            angle++;
            i++;
            continue;
          }
          if (hc === 62) {
            if (angle > 0) angle--;
            i++;
            continue;
          }
          // Fall back to oxc-parser for default types (`=`), parens (`(`), semicolons (`;`), or nested `{` inside `<...>`.
          if (hc === 59 || hc === 61 || hc === 40) return undefined;
          if (hc === 123) {
            if (angle > 0) return undefined;
            break;
          }
          i++;
        }
        if (i >= len || source.charCodeAt(i) !== 123) return undefined;
        // Scan class body `{ ... }`
        let bodyDepth = 0;
        while (i < len) {
          if (!skipWsAndComments()) return undefined;
          if (i >= len) return undefined;
          const bc = source.charCodeAt(i);
          if (bc === 34 || bc === 39 || bc === 96) {
            if (!skipString(bc)) return undefined;
            continue;
          }
          if (bc === 47) return undefined;
          if (bc === 123) bodyDepth++;
          else if (bc === 125) {
            bodyDepth--;
            if (bodyDepth === 0) {
              i++;
              classes.push({ name, end: i });
              break;
            }
          }
          i++;
        }
        if (bodyDepth !== 0) return undefined;
        prevChar = "}";
        prevWord = "";
        continue;
      }
      prevChar = "w";
      prevWord = word;
      continue;
    }
    if (c === 123) brace++;
    else if (c === 125) {
      if (--brace < 0) return undefined;
    } else if (c === 40) paren++;
    else if (c === 41) {
      if (--paren < 0) return undefined;
    } else if (c === 91) bracket++;
    else if (c === 93) {
      if (--bracket < 0) return undefined;
    }
    prevChar = source[i]!;
    prevWord = "";
    i++;
  }

  if (brace !== 0 || paren !== 0 || bracket !== 0) return undefined;
  if (classes.length === 0) return source;
  const pieces: string[] = [];
  let cursor = 0;
  for (const cls of classes) {
    pieces.push(
      source.slice(cursor, cls.end),
      `;if(globalThis.Object.isExtensible(${cls.name}))globalThis.Object.defineProperty(${cls.name}, globalThis.Symbol.for(${METADATA_KEY_LITERAL}), { configurable: true, value: () => ({ version: 1, dependencies: [] }) });`,
    );
    cursor = cls.end;
  }
  return pieces.join("") + source.slice(cursor);
}
