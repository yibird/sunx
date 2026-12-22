import {
  isJsIdentStart,
  isJsIdentPart,
  isWs,
  skipStringLiteral,
  skipTriviaOrString,
  skipWsAndComments,
  containsIdentifier,
} from "./scanner.ts";
import { findLastImportEnd } from "./imports.ts";

function findImportsArrayBounds(source: string): { open: number; close: number } | undefined {
  const len = source.length;
  let i = 0;
  let prevChar = "";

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
      const isModuleDecorator = word === "Module" && prevChar === "@";
      const isDefineModule = word === "defineModule" && prevChar !== ".";
      if (isModuleDecorator || isDefineModule) {
        let j = skipWsAndComments(source, i);
        if (j === -1) return undefined;
        // Skip optional generic type arguments on defineModule<...>(...)
        if (isDefineModule && j < len && source.charCodeAt(j) === 60) {
          let angle = 0;
          while (j < len) {
            const tr = skipTriviaOrString(source, j);
            if (tr === -1) return undefined;
            if (tr > j) {
              j = tr;
              continue;
            }
            const ch = source.charCodeAt(j);
            if (ch === 60) angle++;
            else if (ch === 62) {
              angle--;
              if (angle === 0) {
                j++;
                break;
              }
            }
            j++;
          }
          j = skipWsAndComments(source, j);
          if (j === -1) return undefined;
        }
        if (j >= len || source.charCodeAt(j) !== 40) {
          prevChar = "w";
          continue;
        }
        j = skipWsAndComments(source, j + 1);
        if (j === -1 || j >= len || source.charCodeAt(j) !== 123) {
          prevChar = "w";
          continue;
        }
        // Scan direct properties of the root module options object `{ ... }`.
        let braceDepth = 1;
        let parenDepth = 0;
        let bracketDepth = 0;
        let objPrev = "{";
        let k = j + 1;
        while (k < len && braceDepth > 0) {
          const tr = skipTriviaOrString(source, k);
          if (tr === -1) return undefined;
          if (tr > k) {
            k = tr;
            continue;
          }
          const kc = source.charCodeAt(k);
          if (
            braceDepth === 1 &&
            parenDepth === 0 &&
            bracketDepth === 0 &&
            (objPrev === "{" || objPrev === ",") &&
            isJsIdentStart(kc)
          ) {
            const ks = k;
            k++;
            while (k < len && isJsIdentPart(source.charCodeAt(k))) k++;
            const prop = source.slice(ks, k);
            if (prop === "imports") {
              const colonIdx = skipWsAndComments(source, k);
              if (colonIdx === -1) return undefined;
              if (colonIdx < len && source.charCodeAt(colonIdx) === 58) {
                const arrStart = skipWsAndComments(source, colonIdx + 1);
                if (arrStart === -1 || arrStart >= len || source.charCodeAt(arrStart) !== 91) {
                  return undefined;
                }
                let depth = 1;
                let m = arrStart + 1;
                while (m < len && depth > 0) {
                  const arrTrivia = skipTriviaOrString(source, m);
                  if (arrTrivia === -1) return undefined;
                  if (arrTrivia > m) {
                    m = arrTrivia;
                    continue;
                  }
                  const mc = source.charCodeAt(m);
                  if (mc === 91) depth++;
                  else if (mc === 93) {
                    depth--;
                    if (depth === 0) return { open: arrStart, close: m };
                  }
                  m++;
                }
                return undefined;
              }
            }
            objPrev = "w";
            continue;
          }
          if (kc === 123) braceDepth++;
          else if (kc === 125) braceDepth--;
          else if (kc === 40) parenDepth++;
          else if (kc === 41) parenDepth = Math.max(0, parenDepth - 1);
          else if (kc === 91) bracketDepth++;
          else if (kc === 93) bracketDepth = Math.max(0, bracketDepth - 1);
          objPrev = source[k]!;
          k++;
        }
      }
      prevChar = "w";
      continue;
    }
    prevChar = source[i]!;
    i++;
  }
  return undefined;
}

function hasTopLevelSpread(inner: string): boolean {
  const len = inner.length;
  let i = 0;
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  while (i < len) {
    const next = skipTriviaOrString(inner, i);
    if (next === -1) return true;
    if (next > i) {
      i = next;
      continue;
    }
    const c = inner.charCodeAt(i);
    if (
      brace === 0 &&
      paren === 0 &&
      bracket === 0 &&
      c === 46 &&
      inner.charCodeAt(i + 1) === 46 &&
      inner.charCodeAt(i + 2) === 46
    ) {
      return true;
    }
    if (c === 123) brace++;
    else if (c === 125) brace = Math.max(0, brace - 1);
    else if (c === 40) paren++;
    else if (c === 41) paren = Math.max(0, paren - 1);
    else if (c === 91) bracket++;
    else if (c === 93) bracket = Math.max(0, bracket - 1);
    i++;
  }
  return false;
}

function findLastSignificantTokenEnd(inner: string): number {
  const len = inner.length;
  let i = 0;
  let lastEnd = 0;
  while (i < len) {
    const c = inner.charCodeAt(i);
    if (isWs(c)) {
      i++;
      continue;
    }
    if (c === 47 && i + 1 < len) {
      const n = inner.charCodeAt(i + 1);
      if (n === 47) {
        i += 2;
        while (i < len && inner.charCodeAt(i) !== 10) i++;
        continue;
      }
      if (n === 42) {
        i += 2;
        let closed = false;
        while (i + 1 < len) {
          if (inner.charCodeAt(i) === 42 && inner.charCodeAt(i + 1) === 47) {
            i += 2;
            closed = true;
            break;
          }
          i++;
        }
        if (!closed) return lastEnd;
        continue;
      }
    }
    if (c === 34 || c === 39 || c === 96) {
      const end = skipStringLiteral(inner, i);
      if (end === -1) return lastEnd;
      i = end;
      lastEnd = i;
      continue;
    }
    i++;
    lastEnd = i;
  }
  return lastEnd;
}

/**
 * Inserts an import and appends `moduleExportName` to `imports: [...]` inside `@Module({ ... })`
 * or `defineModule({ ... })` without reformatting unrelated lines. Returns `undefined` when ambiguous.
 */
export function registerInAppModule(
  sourceText: string,
  moduleExportName: string,
  importPath: string,
): string | undefined {
  if (containsIdentifier(sourceText, moduleExportName)) {
    return undefined;
  }

  const bounds = findImportsArrayBounds(sourceText);
  if (!bounds) return undefined;

  const inner = sourceText.slice(bounds.open + 1, bounds.close);
  if (hasTopLevelSpread(inner)) return undefined;

  const importLine = `import { ${moduleExportName} } from "${importPath}";`;
  const newline = sourceText.includes("\r\n") ? "\r\n" : "\n";
  const lastImportEnd = findLastImportEnd(sourceText);
  const lastTokenEnd = findLastSignificantTokenEnd(inner);

  let replacement: string;
  if (lastTokenEnd === 0 && inner.trim().length === 0) {
    replacement = moduleExportName;
  } else if (inner.includes("\n")) {
    const needsComma = lastTokenEnd > 0 && inner[lastTokenEnd - 1] !== ",";
    const indentMatch = /\n([ \t]+)(?!\/\/|\/\*)\S/.exec(inner) ?? /\n([ \t]+)\S/.exec(inner);
    const indent = indentMatch ? indentMatch[1]! : "    ";
    const closeIndentMatch = /\n([ \t]*)$/.exec(inner);
    const closeIndent = closeIndentMatch ? closeIndentMatch[1]! : "  ";
    const bodyWithoutCloseIndent = inner.replace(/[ \t]*$/, "");
    const commaAdjusted =
      needsComma && lastTokenEnd > 0
        ? `${bodyWithoutCloseIndent.slice(0, lastTokenEnd)},${bodyWithoutCloseIndent.slice(lastTokenEnd)}`
        : bodyWithoutCloseIndent;
    replacement = `${commaAdjusted.trimEnd()}${newline}${indent}${moduleExportName},${newline}${closeIndent}`;
  } else {
    const needsComma = lastTokenEnd > 0 && inner[lastTokenEnd - 1] !== ",";
    replacement =
      lastTokenEnd === 0
        ? `${moduleExportName} ${inner.trimStart()}`
        : `${inner.slice(0, lastTokenEnd)}${needsComma ? "," : ""} ${moduleExportName}${inner.slice(lastTokenEnd)}`;
  }

  // Apply the imports array edit first (later offset) so lastImportEnd stays valid.
  const withModule = `${sourceText.slice(0, bounds.open + 1)}${replacement}${sourceText.slice(bounds.close)}`;
  if (lastImportEnd !== undefined) {
    return `${withModule.slice(0, lastImportEnd)}${newline}${importLine}${withModule.slice(lastImportEnd)}`;
  }
  return `${importLine}${newline}${withModule}`;
}
