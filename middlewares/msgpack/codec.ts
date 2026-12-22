// @sunxjs/transform-ignore
export interface MsgpackDecodeOptions {
  /** 最大嵌套深度（默认 `64`）。 */
  readonly maxDepth?: number;
  /** 单次数组或 Map 允许声明的最大元素数量（默认 `100_000`，防御大长度头内存耗尽攻击）。 */
  readonly maxCollectionLength?: number;
}

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

const MIN_INT64 = -0x8000000000000000n;
const MAX_UINT64 = 0xffffffffffffffffn;
const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIG = BigInt(Number.MIN_SAFE_INTEGER);

let sharedBuf: Uint8Array | undefined = new Uint8Array(8192);

class EncoderState {
  buf: Uint8Array;
  view: DataView;
  offset = 0;
  readonly seen = new Set<object>();

  constructor(initial: Uint8Array) {
    this.buf = initial;
    this.view = new DataView(initial.buffer, initial.byteOffset, initial.byteLength);
  }

  ensure(extra: number): void {
    const needed = this.offset + extra;
    if (needed <= this.buf.byteLength) return;
    let cap = this.buf.byteLength * 2;
    while (cap < needed) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.offset));
    this.buf = next;
    this.view = new DataView(next.buffer, next.byteOffset, next.byteLength);
  }

  u8(b: number): void {
    this.ensure(1);
    this.buf[this.offset++] = b;
  }

  u16(tag: number, v: number): void {
    this.ensure(3);
    this.buf[this.offset] = tag;
    this.view.setUint16(this.offset + 1, v);
    this.offset += 3;
  }

  u32(tag: number, v: number): void {
    this.ensure(5);
    this.buf[this.offset] = tag;
    this.view.setUint32(this.offset + 1, v >>> 0);
    this.offset += 5;
  }

  i16(tag: number, v: number): void {
    this.ensure(3);
    this.buf[this.offset] = tag;
    this.view.setInt16(this.offset + 1, v);
    this.offset += 3;
  }

  i32(tag: number, v: number): void {
    this.ensure(5);
    this.buf[this.offset] = tag;
    this.view.setInt32(this.offset + 1, v | 0);
    this.offset += 5;
  }

  u64(tag: number, v: bigint): void {
    this.ensure(9);
    this.buf[this.offset] = tag;
    this.view.setBigUint64(this.offset + 1, v);
    this.offset += 9;
  }

  i64(tag: number, v: bigint): void {
    this.ensure(9);
    this.buf[this.offset] = tag;
    this.view.setBigInt64(this.offset + 1, v);
    this.offset += 9;
  }
}

function writeNumber(s: EncoderState, v: number): void {
  if (
    Number.isInteger(v) &&
    !Object.is(v, -0) &&
    v >= Number.MIN_SAFE_INTEGER &&
    v <= Number.MAX_SAFE_INTEGER
  ) {
    if (v >= 0) {
      if (v <= 0x7f) s.u8(v);
      else if (v <= 0xff) {
        s.ensure(2);
        s.buf[s.offset] = 0xcc;
        s.buf[s.offset + 1] = v;
        s.offset += 2;
      } else if (v <= 0xffff) s.u16(0xcd, v);
      else if (v <= 0xffffffff) s.u32(0xce, v);
      else s.u64(0xcf, BigInt(v));
      return;
    }
    if (v >= -32) s.u8(0xe0 | (v + 32));
    else if (v >= -0x80) {
      s.ensure(2);
      s.buf[s.offset] = 0xd0;
      s.view.setInt8(s.offset + 1, v);
      s.offset += 2;
    } else if (v >= -0x8000) s.i16(0xd1, v);
    else if (v >= -0x80000000) s.i32(0xd2, v);
    else s.i64(0xd3, BigInt(v));
    return;
  }
  s.ensure(9);
  s.buf[s.offset] = 0xcb;
  s.view.setFloat64(s.offset + 1, v);
  s.offset += 9;
}

function writeBigInt(s: EncoderState, v: bigint): void {
  if (v >= 0n) {
    if (v > MAX_UINT64) throw new TypeError("BigInt exceeds 64-bit MessagePack range.");
    if (v <= MAX_SAFE_BIG) writeNumber(s, Number(v));
    else s.u64(0xcf, v);
    return;
  }
  if (v < MIN_INT64) throw new TypeError("BigInt exceeds 64-bit MessagePack range.");
  if (v >= MIN_SAFE_BIG) writeNumber(s, Number(v));
  else s.i64(0xd3, v);
}

function writeString(s: EncoderState, str: string): void {
  const maxBytes = str.length * 3;
  s.ensure(5 + maxBytes);
  const start = s.offset + 5;
  const { written } = UTF8_ENCODER.encodeInto(str, s.buf.subarray(start));
  if (written <= 31) {
    s.buf[s.offset] = 0xa0 | written;
    s.buf.copyWithin(s.offset + 1, start, start + written);
    s.offset += 1 + written;
  } else if (written <= 0xff) {
    s.buf[s.offset] = 0xd9;
    s.buf[s.offset + 1] = written;
    s.buf.copyWithin(s.offset + 2, start, start + written);
    s.offset += 2 + written;
  } else if (written <= 0xffff) {
    s.buf[s.offset] = 0xda;
    s.view.setUint16(s.offset + 1, written);
    s.buf.copyWithin(s.offset + 3, start, start + written);
    s.offset += 3 + written;
  } else {
    s.buf[s.offset] = 0xdb;
    s.view.setUint32(s.offset + 1, written);
    s.offset += 5 + written;
  }
}

function writeBinary(s: EncoderState, bytes: Uint8Array): void {
  const len = bytes.byteLength;
  if (len <= 0xff) {
    s.ensure(2 + len);
    s.buf[s.offset] = 0xc4;
    s.buf[s.offset + 1] = len;
    s.buf.set(bytes, s.offset + 2);
    s.offset += 2 + len;
  } else if (len <= 0xffff) {
    s.ensure(3 + len);
    s.buf[s.offset] = 0xc5;
    s.view.setUint16(s.offset + 1, len);
    s.buf.set(bytes, s.offset + 3);
    s.offset += 3 + len;
  } else {
    s.ensure(5 + len);
    s.buf[s.offset] = 0xc6;
    s.view.setUint32(s.offset + 1, len);
    s.buf.set(bytes, s.offset + 5);
    s.offset += 5 + len;
  }
}

function writeDate(s: EncoderState, date: Date): void {
  const ms = date.getTime();
  if (Number.isNaN(ms)) {
    s.u8(0xc0);
    return;
  }
  const sec = Math.floor(ms / 1000);
  const nsec = (ms - sec * 1000) * 1_000_000;
  if (nsec === 0 && sec >= 0 && sec <= 0xffffffff) {
    s.ensure(6);
    s.buf[s.offset] = 0xd6;
    s.buf[s.offset + 1] = 0xff;
    s.view.setUint32(s.offset + 2, sec >>> 0);
    s.offset += 6;
  } else if (sec >= 0 && sec < 0x400000000) {
    s.ensure(10);
    s.buf[s.offset] = 0xd7;
    s.buf[s.offset + 1] = 0xff;
    s.view.setBigUint64(s.offset + 2, (BigInt(nsec) << 34n) | BigInt(sec));
    s.offset += 10;
  } else {
    s.ensure(15);
    s.buf[s.offset] = 0xc7;
    s.buf[s.offset + 1] = 12;
    s.buf[s.offset + 2] = 0xff;
    s.view.setUint32(s.offset + 3, nsec >>> 0);
    s.view.setBigInt64(s.offset + 7, BigInt(sec));
    s.offset += 15;
  }
}

function writeMapHeader(s: EncoderState, count: number): void {
  if (count <= 15) s.u8(0x80 | count);
  else if (count <= 0xffff) s.u16(0xde, count);
  else s.u32(0xdf, count);
}

function writeValue(s: EncoderState, val: unknown): void {
  if (val === null || val === undefined) {
    s.u8(0xc0);
    return;
  }
  const t = typeof val;
  if (t === "boolean") {
    s.u8(val ? 0xc3 : 0xc2);
    return;
  }
  if (t === "number") {
    writeNumber(s, val as number);
    return;
  }
  if (t === "string") {
    writeString(s, val as string);
    return;
  }
  if (t === "bigint") {
    writeBigInt(s, val as bigint);
    return;
  }
  if (t !== "object") {
    s.u8(0xc0);
    return;
  }

  if (val instanceof Uint8Array) {
    writeBinary(s, val);
    return;
  }
  if (val instanceof ArrayBuffer) {
    writeBinary(s, new Uint8Array(val));
    return;
  }
  if (ArrayBuffer.isView(val)) {
    writeBinary(s, new Uint8Array(val.buffer, val.byteOffset, val.byteLength));
    return;
  }
  if (val instanceof Date) {
    writeDate(s, val);
    return;
  }

  const obj = val as Record<string, unknown>;
  if (typeof obj.toJSON === "function") {
    writeValue(s, (obj.toJSON as () => unknown)());
    return;
  }

  if (s.seen.has(obj)) {
    throw new TypeError("Cannot encode circular structure to MessagePack.");
  }
  s.seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      const len = obj.length;
      if (len <= 15) s.u8(0x90 | len);
      else if (len <= 0xffff) s.u16(0xdc, len);
      else s.u32(0xdd, len);
      for (let i = 0; i < len; i++) writeValue(s, obj[i]);
      return;
    }
    if (obj instanceof Map) {
      writeMapHeader(s, obj.size);
      for (const [k, v] of obj) {
        writeValue(s, k);
        writeValue(s, v);
      }
      return;
    }
    const keys = Object.keys(obj);
    let count = 0;
    for (let i = 0; i < keys.length; i++) {
      const v = obj[keys[i]!];
      if (v !== undefined && typeof v !== "function" && typeof v !== "symbol") count++;
    }
    writeMapHeader(s, count);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      const v = obj[k];
      if (v !== undefined && typeof v !== "function" && typeof v !== "symbol") {
        writeString(s, k);
        writeValue(s, v);
      }
    }
  } finally {
    s.seen.delete(obj);
  }
}

/** 将任意 JavaScript 值编码为紧凑的 MessagePack `Uint8Array`。 */
export function encodeMsgpack(value: unknown): Uint8Array {
  const scratch = sharedBuf ?? new Uint8Array(8192);
  sharedBuf = undefined;
  const state = new EncoderState(scratch);
  try {
    writeValue(state, value);
    return state.buf.slice(0, state.offset);
  } finally {
    if (state.buf.byteLength <= 1024 * 1024) {
      sharedBuf = state.buf;
    }
  }
}

/** 解码 MessagePack `Uint8Array`（带边界检查、深度/长度上限与 `__proto__` 原型污染防护）。 */
export function decodeMsgpack(bytes: Uint8Array, options: MsgpackDecodeOptions = {}): unknown {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError("decodeMsgpack expects a Uint8Array.");
  }
  const maxDepth = options.maxDepth ?? 64;
  const maxCollectionLength = options.maxCollectionLength ?? 100_000;
  const len = bytes.byteLength;
  if (len === 0) throw new RangeError("Unexpected end of MessagePack input.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, len);
  let pos = 0;

  const need = (n: number): void => {
    if (pos + n > len) throw new RangeError("Unexpected end of MessagePack input.");
  };

  const readStr = (byteLen: number): string => {
    need(byteLen);
    const slice = bytes.subarray(pos, pos + byteLen);
    pos += byteLen;
    return UTF8_DECODER.decode(slice);
  };

  const readBin = (byteLen: number): Uint8Array => {
    need(byteLen);
    const out = bytes.slice(pos, pos + byteLen);
    pos += byteLen;
    return out;
  };

  const readExt = (extLen: number, depth: number): unknown => {
    need(1 + extLen);
    const type = view.getInt8(pos);
    pos += 1;
    if (type === -1) {
      if (extLen === 4) {
        const sec = view.getUint32(pos);
        pos += 4;
        return new Date(sec * 1000);
      }
      if (extLen === 8) {
        const data64 = view.getBigUint64(pos);
        pos += 8;
        const nsec = Number(data64 >> 34n);
        const sec = Number(data64 & 0x3ffffffffn);
        return new Date(sec * 1000 + Math.floor(nsec / 1_000_000));
      }
      if (extLen === 12) {
        const nsec = view.getUint32(pos);
        const sec = Number(view.getBigInt64(pos + 4));
        pos += 12;
        return new Date(sec * 1000 + Math.floor(nsec / 1_000_000));
      }
    }
    void depth;
    const data = bytes.slice(pos, pos + extLen);
    pos += extLen;
    return { extType: type, data };
  };

  const readArr = (count: number, depth: number): unknown[] => {
    if (depth > maxDepth) throw new RangeError("MessagePack maximum nesting depth exceeded.");
    if (count > maxCollectionLength || pos + count > len) {
      throw new RangeError("MessagePack array length exceeds limit.");
    }
    const arr = new Array<unknown>(count);
    for (let i = 0; i < count; i++) arr[i] = readVal(depth);
    return arr;
  };

  const readMap = (count: number, depth: number): Record<string, unknown> => {
    if (depth > maxDepth) throw new RangeError("MessagePack maximum nesting depth exceeded.");
    if (count > maxCollectionLength || pos + count * 2 > len) {
      throw new RangeError("MessagePack map length exceeds limit.");
    }
    const obj: Record<string, unknown> = {};
    for (let i = 0; i < count; i++) {
      const k = readVal(depth);
      const v = readVal(depth);
      const key = String(k);
      if (key === "__proto__") continue;
      obj[key] = v;
    }
    return obj;
  };

  const readVal = (depth: number): unknown => {
    need(1);
    const b = bytes[pos++]!;
    if (b <= 0x7f) return b;
    if (b >= 0xe0) return b - 256;
    if (b >= 0xa0 && b <= 0xbf) return readStr(b & 0x1f);
    if (b >= 0x90 && b <= 0x9f) return readArr(b & 0x0f, depth + 1);
    if (b >= 0x80 && b <= 0x8f) return readMap(b & 0x0f, depth + 1);

    switch (b) {
      case 0xc0:
        return null;
      case 0xc2:
        return false;
      case 0xc3:
        return true;
      case 0xc4: {
        need(1);
        return readBin(bytes[pos++]!);
      }
      case 0xc5: {
        need(2);
        const n = view.getUint16(pos);
        pos += 2;
        return readBin(n);
      }
      case 0xc6: {
        need(4);
        const n = view.getUint32(pos);
        pos += 4;
        return readBin(n);
      }
      case 0xc7: {
        need(1);
        return readExt(bytes[pos++]!, depth);
      }
      case 0xc8: {
        need(2);
        const n = view.getUint16(pos);
        pos += 2;
        return readExt(n, depth);
      }
      case 0xc9: {
        need(4);
        const n = view.getUint32(pos);
        pos += 4;
        return readExt(n, depth);
      }
      case 0xca: {
        need(4);
        const v = view.getFloat32(pos);
        pos += 4;
        return v;
      }
      case 0xcb: {
        need(8);
        const v = view.getFloat64(pos);
        pos += 8;
        return v;
      }
      case 0xcc: {
        need(1);
        return bytes[pos++]!;
      }
      case 0xcd: {
        need(2);
        const v = view.getUint16(pos);
        pos += 2;
        return v;
      }
      case 0xce: {
        need(4);
        const v = view.getUint32(pos);
        pos += 4;
        return v;
      }
      case 0xcf: {
        need(8);
        const big = view.getBigUint64(pos);
        pos += 8;
        return big <= MAX_SAFE_BIG ? Number(big) : big;
      }
      case 0xd0: {
        need(1);
        return view.getInt8(pos++);
      }
      case 0xd1: {
        need(2);
        const v = view.getInt16(pos);
        pos += 2;
        return v;
      }
      case 0xd2: {
        need(4);
        const v = view.getInt32(pos);
        pos += 4;
        return v;
      }
      case 0xd3: {
        need(8);
        const big = view.getBigInt64(pos);
        pos += 8;
        return big >= MIN_SAFE_BIG && big <= MAX_SAFE_BIG ? Number(big) : big;
      }
      case 0xd4:
        return readExt(1, depth);
      case 0xd5:
        return readExt(2, depth);
      case 0xd6:
        return readExt(4, depth);
      case 0xd7:
        return readExt(8, depth);
      case 0xd8:
        return readExt(16, depth);
      case 0xd9: {
        need(1);
        return readStr(bytes[pos++]!);
      }
      case 0xda: {
        need(2);
        const n = view.getUint16(pos);
        pos += 2;
        return readStr(n);
      }
      case 0xdb: {
        need(4);
        const n = view.getUint32(pos);
        pos += 4;
        return readStr(n);
      }
      case 0xdc: {
        need(2);
        const n = view.getUint16(pos);
        pos += 2;
        return readArr(n, depth + 1);
      }
      case 0xdd: {
        need(4);
        const n = view.getUint32(pos);
        pos += 4;
        return readArr(n, depth + 1);
      }
      case 0xde: {
        need(2);
        const n = view.getUint16(pos);
        pos += 2;
        return readMap(n, depth + 1);
      }
      case 0xdf: {
        need(4);
        const n = view.getUint32(pos);
        pos += 4;
        return readMap(n, depth + 1);
      }
      default:
        throw new SyntaxError(`Unsupported or reserved MessagePack byte 0x${b.toString(16)}.`);
    }
  };

  const result = readVal(0);
  if (pos !== len) {
    throw new SyntaxError("Trailing bytes after MessagePack payload.");
  }
  return result;
}
