export function isJsIdentStart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}

export function isJsIdentPart(c: number): boolean {
  return isJsIdentStart(c) || (c >= 48 && c <= 57);
}

export function isHorizontalWs(c: number): boolean {
  return c === 32 || c === 9;
}

export function isWs(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13 || c === 11 || c === 12;
}

/** Skips a single/double-quoted string or template literal (including nested `${...}`). Returns end index or `-1`. */
export function skipStringLiteral(source: string, start: number): number {
  const quote = source.charCodeAt(start);
  const len = source.length;
  let i = start + 1;
  while (i < len) {
    const c = source.charCodeAt(i);
    if (c === 92) {
      i += 2;
      continue;
    }
    if (quote === 96 && c === 36 && i + 1 < len && source.charCodeAt(i + 1) === 123) {
      i += 2;
      let depth = 1;
      while (i < len && depth > 0) {
        const next = skipTriviaOrString(source, i);
        if (next === -1) return -1;
        if (next > i) {
          i = next;
          continue;
        }
        const ic = source.charCodeAt(i);
        if (ic === 123) depth++;
        else if (ic === 125) depth--;
        i++;
      }
      if (depth !== 0) return -1;
      continue;
    }
    if (quote !== 96 && (c === 10 || c === 13)) return -1;
    i++;
    if (c === quote) return i;
  }
  return -1;
}

/** Skips whitespace, line/block comments, or string/template literals starting at `index`. Returns end index or `-1` on unterminated literal/comment. */
export function skipTriviaOrString(source: string, index: number): number {
  const len = source.length;
  const c = source.charCodeAt(index);
  if (isWs(c)) {
    let i = index + 1;
    while (i < len && isWs(source.charCodeAt(i))) i++;
    return i;
  }
  if (c === 47 && index + 1 < len) {
    const n = source.charCodeAt(index + 1);
    if (n === 47) {
      let i = index + 2;
      while (i < len && source.charCodeAt(i) !== 10) i++;
      return i;
    }
    if (n === 42) {
      let i = index + 2;
      while (i + 1 < len) {
        if (source.charCodeAt(i) === 42 && source.charCodeAt(i + 1) === 47) return i + 2;
        i++;
      }
      return -1;
    }
  }
  if (c === 34 || c === 39 || c === 96) {
    return skipStringLiteral(source, index);
  }
  return index;
}

export function skipWsAndComments(source: string, index: number): number {
  const len = source.length;
  let i = index;
  while (i < len) {
    const c = source.charCodeAt(i);
    if (isWs(c)) {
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
        if (!closed) return -1;
        continue;
      }
    }
    break;
  }
  return i;
}

export function skipLineTail(source: string, index: number): number {
  const len = source.length;
  let i = index;
  while (i < len && isHorizontalWs(source.charCodeAt(i))) i++;
  if (i < len && source.charCodeAt(i) === 59) {
    i++;
    while (i < len && isHorizontalWs(source.charCodeAt(i))) i++;
  }
  if (i + 1 < len && source.charCodeAt(i) === 47 && source.charCodeAt(i + 1) === 47) {
    i += 2;
    while (i < len && source.charCodeAt(i) !== 10 && source.charCodeAt(i) !== 13) i++;
  }
  return i;
}

export function containsIdentifier(source: string, target: string): boolean {
  const len = source.length;
  let i = 0;
  while (i < len) {
    const next = skipTriviaOrString(source, i);
    if (next === -1) return false;
    if (next > i) {
      i = next;
      continue;
    }
    if (isJsIdentStart(source.charCodeAt(i))) {
      const start = i;
      i++;
      while (i < len && isJsIdentPart(source.charCodeAt(i))) i++;
      if (source.slice(start, i) === target) return true;
      continue;
    }
    i++;
  }
  return false;
}
