type Decoder = (input: string) => string;

function includesGuard(input: string): string {
  if (typeof input !== "string" || input.includes("%")) return decodeURIComponent(input);
  return input;
}

function indexGuard(input: string): string {
  if (typeof input !== "string" || input.indexOf("%") !== -1) return decodeURIComponent(input);
  return input;
}

function hexDigit(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

function escapedByte(input: string, marker: number): number {
  const high = hexDigit(input.charCodeAt(marker + 1));
  const low = hexDigit(input.charCodeAt(marker + 2));
  return (high << 4) | low;
}

function singleAscii(input: string): string {
  if (typeof input !== "string") return decodeURIComponent(input);
  const first = input.indexOf("%");
  if (first === -1) return input;
  const byte = escapedByte(input, first);
  if (byte < 0 || byte > 0x7f || input.indexOf("%", first + 3) !== -1) {
    return decodeURIComponent(input);
  }
  return input.slice(0, first) + String.fromCharCode(byte) + input.slice(first + 3);
}

function asciiRuns(input: string): string {
  if (typeof input !== "string") return decodeURIComponent(input);
  let marker = input.indexOf("%");
  if (marker === -1) return input;
  let output = "";
  let start = 0;
  do {
    const byte = escapedByte(input, marker);
    if (byte < 0 || byte > 0x7f) return decodeURIComponent(input);
    output += input.slice(start, marker) + String.fromCharCode(byte);
    start = marker + 3;
    marker = input.indexOf("%", start);
  } while (marker !== -1);
  return output + input.slice(start);
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function denseUtf8(input: string): string {
  if (typeof input !== "string") return decodeURIComponent(input);
  const first = input.indexOf("%");
  if (first === -1) return input;
  const remaining = input.length - first;
  if (remaining < 12 || remaining % 3 !== 0) return decodeURIComponent(input);
  const bytes = new Uint8Array(remaining / 3);
  for (let i = 0, marker = first; i < bytes.length; i++, marker += 3) {
    if (input.charCodeAt(marker) !== 37) return decodeURIComponent(input);
    const byte = escapedByte(input, marker);
    if (byte < 0) return decodeURIComponent(input);
    bytes[i] = byte;
  }
  try {
    return input.slice(0, first) + utf8.decode(bytes);
  } catch {
    return decodeURIComponent(input);
  }
}

export const variants: Record<string, Decoder> = {
  includes: includesGuard,
  index: indexGuard,
  "single-ascii": singleAscii,
  "ascii-runs": asciiRuns,
  "dense-utf8": denseUtf8,
};
