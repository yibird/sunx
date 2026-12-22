// @sunxjs/transform-ignore
/** 零正则解析 `str[start..end)` 为 32 位无符号 IPv4 整数；语法非法时返回 `-1`。 */
export function parseIpv4Range(str: string, start: number, end: number): number {
  if (start >= end) return -1;
  let octets = 0;
  let cur = 0;
  let digits = 0;
  let leadingZero = false;
  let acc = 0;

  for (let i = start; i <= end; i++) {
    const c = i < end ? str.charCodeAt(i) : 46;
    if (c === 46) {
      if (digits === 0 || octets >= 4) return -1;
      acc = ((acc << 8) | cur) >>> 0;
      octets++;
      cur = 0;
      digits = 0;
      leadingZero = false;
      continue;
    }
    if (c < 48 || c > 57) return -1;
    if (leadingZero) return -1;
    const d = c - 48;
    if (digits === 0 && d === 0) leadingZero = true;
    cur = cur * 10 + d;
    if (cur > 255) return -1;
    digits++;
  }
  return octets === 4 ? acc : -1;
}

function hexVal(c: number): number {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 97 && c <= 102) return c - 87;
  if (c >= 65 && c <= 70) return c - 55;
  return -1;
}

function parseHexGroups(str: string, start: number, end: number, out: number[]): boolean {
  if (start === end) return true;
  let val = 0;
  let digits = 0;
  for (let i = start; i <= end; i++) {
    const c = i < end ? str.charCodeAt(i) : 58;
    if (c === 58) {
      if (digits === 0 || digits > 4) return false;
      out.push(val);
      val = 0;
      digits = 0;
      continue;
    }
    const h = hexVal(c);
    if (h === -1) return false;
    val = (val << 4) | h;
    digits++;
    if (digits > 4) return false;
  }
  return true;
}

/** 零正则解析 `str[start..end)` 为 128 位 `BigInt` IPv6 地址（含 `::` 压缩、`%zone` 剥离与内嵌 IPv4）。 */
export function parseIpv6Range(str: string, start: number, end: number): bigint | null {
  let limit = end;
  for (let i = start; i < end; i++) {
    if (str.charCodeAt(i) === 37) {
      if (i === end - 1) return null;
      limit = i;
      break;
    }
  }
  if (limit - start < 2) return null;

  // Detect embedded trailing IPv4 dotted-quad (e.g. ::ffff:192.168.1.1)
  let firstDot = -1;
  for (let i = start; i < limit; i++) {
    if (str.charCodeAt(i) === 46) {
      firstDot = i;
      break;
    }
  }

  let v4TailHigh = -1;
  let v4TailLow = -1;
  let hexEnd = limit;
  if (firstDot !== -1) {
    let lastColon = -1;
    for (let i = firstDot - 1; i >= start; i--) {
      if (str.charCodeAt(i) === 58) {
        lastColon = i;
        break;
      }
    }
    if (lastColon === -1) return null;
    const v4 = parseIpv4Range(str, lastColon + 1, limit);
    if (v4 < 0) return null;
    v4TailHigh = (v4 >>> 16) & 0xffff;
    v4TailLow = v4 & 0xffff;
    // Preserve `::` if the colon before IPv4 belonged to `::`, otherwise trim the single separator colon
    if (lastColon > start && str.charCodeAt(lastColon - 1) === 58) {
      hexEnd = lastColon + 1;
    } else {
      if (lastColon === start) return null;
      hexEnd = lastColon;
    }
  }

  // Locate at most one `::` in str[start..hexEnd)
  let dblIdx = -1;
  for (let i = start; i < hexEnd - 1; i++) {
    if (str.charCodeAt(i) === 58 && str.charCodeAt(i + 1) === 58) {
      if (dblIdx !== -1) return null;
      if (i + 2 < hexEnd && str.charCodeAt(i + 2) === 58) return null;
      dblIdx = i;
    }
  }

  const maxHexGroups = v4TailHigh !== -1 ? 6 : 8;
  const head: number[] = [];
  const tail: number[] = [];

  if (dblIdx === -1) {
    if (!parseHexGroups(str, start, hexEnd, head)) return null;
    if (head.length !== maxHexGroups) return null;
  } else {
    if (!parseHexGroups(str, start, dblIdx, head)) return null;
    if (!parseHexGroups(str, dblIdx + 2, hexEnd, tail)) return null;
    if (head.length + tail.length >= maxHexGroups) return null;
  }

  let acc = 0n;
  for (let i = 0; i < head.length; i++) {
    acc = (acc << 16n) | BigInt(head[i]!);
  }
  const zeros = maxHexGroups - head.length - tail.length;
  if (dblIdx !== -1 && zeros > 0) {
    acc <<= BigInt(zeros * 16);
  }
  for (let i = 0; i < tail.length; i++) {
    acc = (acc << 16n) | BigInt(tail[i]!);
  }
  if (v4TailHigh !== -1) {
    acc = (acc << 32n) | (BigInt(v4TailHigh) << 16n) | BigInt(v4TailLow);
  }
  return acc;
}

export function parsePrefixLen(str: string, start: number, end: number, max: number): number {
  if (start >= end || end - start > 3) return -1;
  if (end - start > 1 && str.charCodeAt(start) === 48) return -1;
  let n = 0;
  for (let i = start; i < end; i++) {
    const c = str.charCodeAt(i);
    if (c < 48 || c > 57) return -1;
    n = n * 10 + (c - 48);
  }
  return n <= max ? n : -1;
}

export function unwrapHostBounds(raw: string): readonly [number, number] {
  let s = 0;
  let e = raw.length;
  while (s < e && raw.charCodeAt(s) <= 32) s++;
  while (e > s && raw.charCodeAt(e - 1) <= 32) e--;
  if (s < e && raw.charCodeAt(s) === 91) {
    for (let i = s + 1; i < e; i++) {
      if (raw.charCodeAt(i) === 93) return [s + 1, i];
    }
  }
  return [s, e];
}
