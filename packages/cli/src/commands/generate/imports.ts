import {
  isJsIdentStart,
  isJsIdentPart,
  isHorizontalWs,
  skipStringLiteral,
  skipTriviaOrString,
  skipWsAndComments,
  skipLineTail,
} from "./scanner.ts";

export function findLastImportEnd(source: string): number | undefined {
  const len = source.length;
  let i = 0;
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  let prevChar = "";
  let lastImportEnd: number | undefined;

  while (i < len) {
    const next = skipTriviaOrString(source, i);
    if (next === -1) return undefined;
    if (next > i) {
      i = next;
      continue;
    }
    const c = source.charCodeAt(i);
    if (isJsIdentStart(c)) {
      const start = i;
      i++;
      while (i < len && isJsIdentPart(source.charCodeAt(i))) i++;
      const word = source.slice(start, i);
      if (word === "import" && brace === 0 && paren === 0 && bracket === 0 && prevChar !== ".") {
        const afterImport = skipWsAndComments(source, i);
        if (afterImport === -1) return undefined;
        const ahead = afterImport < len ? source[afterImport] : "";
        if (ahead !== "(" && ahead !== ".") {
          // Scan full import declaration (multiline named imports, side-effect imports, attributes).
          let j = afterImport;
          let impBrace = 0;
          let sawFrom = false;
          const isSideEffect = ahead === '"' || ahead === "'";
          let specifierEnd: number | undefined;
          let done = false;
          while (j < len) {
            const jc = source.charCodeAt(j);
            if (jc === 34 || jc === 39) {
              const strEnd = skipStringLiteral(source, j);
              if (strEnd === -1) return undefined;
              j = strEnd;
              if (impBrace === 0 && (sawFrom || isSideEffect)) {
                specifierEnd = j;
                const peek = skipWsAndComments(source, j);
                if (peek === -1) return undefined;
                if (peek < len && source.charCodeAt(peek) === 59) {
                  lastImportEnd = skipLineTail(source, peek);
                  i = lastImportEnd;
                  done = true;
                  break;
                }
                const maybeAttr =
                  peek < len && isJsIdentStart(source.charCodeAt(peek))
                    ? (() => {
                        let k = peek + 1;
                        while (k < len && isJsIdentPart(source.charCodeAt(k))) k++;
                        return source.slice(peek, k);
                      })()
                    : "";
                if (maybeAttr !== "with" && maybeAttr !== "assert") {
                  let tail = j;
                  while (tail < len && isHorizontalWs(source.charCodeAt(tail))) tail++;
                  if (
                    tail + 1 < len &&
                    source.charCodeAt(tail) === 47 &&
                    source.charCodeAt(tail + 1) === 47
                  ) {
                    tail = skipLineTail(source, tail);
                  }
                  lastImportEnd = tail;
                  i = tail;
                  done = true;
                  break;
                }
              }
              continue;
            }
            const trivia = skipTriviaOrString(source, j);
            if (trivia === -1) return undefined;
            if (trivia > j) {
              j = trivia;
              continue;
            }
            if (jc === 123) {
              impBrace++;
              j++;
              continue;
            }
            if (jc === 125) {
              if (impBrace > 0) impBrace--;
              j++;
              if (impBrace === 0 && specifierEnd !== undefined) {
                lastImportEnd = skipLineTail(source, j);
                i = lastImportEnd;
                done = true;
                break;
              }
              continue;
            }
            if (jc === 59 && impBrace === 0) {
              lastImportEnd = skipLineTail(source, j);
              i = lastImportEnd;
              done = true;
              break;
            }
            if (isJsIdentStart(jc)) {
              const ws = j;
              j++;
              while (j < len && isJsIdentPart(source.charCodeAt(j))) j++;
              if (impBrace === 0 && source.slice(ws, j) === "from") sawFrom = true;
              continue;
            }
            j++;
          }
          if (!done && specifierEnd !== undefined) {
            lastImportEnd = skipLineTail(source, specifierEnd);
            i = lastImportEnd;
          } else if (!done) {
            return undefined;
          }
          prevChar = ";";
          continue;
        }
      }
      prevChar = "w";
      continue;
    }
    if (c === 123) brace++;
    else if (c === 125) brace = Math.max(0, brace - 1);
    else if (c === 40) paren++;
    else if (c === 41) paren = Math.max(0, paren - 1);
    else if (c === 91) bracket++;
    else if (c === 93) bracket = Math.max(0, bracket - 1);
    prevChar = source[i]!;
    i++;
  }
  return lastImportEnd;
}
