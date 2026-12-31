import { describe, test } from "bun:test";
import { fastDecodeURIComponent } from "../src/routing/decode-uri-component.ts";

type Decoder = (input: string) => string;

const variant = process.env.DECODE_URI_VARIANT;
const decode: Decoder = variant
  ? (await import("../bench/decode-uri-component-variants.ts")).variants[variant]!
  : fastDecodeURIComponent;

function outcome(fn: Decoder, input: string) {
  try {
    return { value: fn(input) };
  } catch (error) {
    return { error: Object.getPrototypeOf(error), name: (error as Error).name };
  }
}

function check(input: string): void {
  const actual = outcome(decode, input);
  const expected = outcome(decodeURIComponent, input);
  if (
    actual.value !== expected.value ||
    actual.error !== expected.error ||
    actual.name !== expected.name
  ) {
    throw new Error(`decodeURIComponent mismatch for ${JSON.stringify(input)}`, {
      cause: { actual, expected },
    });
  }
}

function escapeByte(byte: number): string {
  return `%${byte.toString(16).padStart(2, "0")}`;
}

describe("fastDecodeURIComponent differential tests", () => {
  test("URL components, escaped controls, boundaries, and literal UTF-16", () => {
    for (const input of [
      "",
      "a",
      "/api/v1?q=x+y",
      "+++",
      "%2b+%2B",
      "%2F%3F%23%26%3D%5B%5D",
      "%00%01%1f%7F",
      "%2520%25",
      "\u0000\n\r",
      "hello%20world",
      "%41x%42%43y%44",
      "中文/日本語/🚀",
      "中文/%E6%B1%89%E5%AD%97/%e6%97%a5%e6%9c%ac%e8%aa%9e",
      "🚀%F0%9F%98%80+%F0%9F%91%A9%E2%80%8D%F0%9F%92%BB",
      "%EF%BB%BF%EF%BB%BF",
      "%7F%C2%80%DF%BF%E0%A0%80%ED%9F%BF%EE%80%80%EF%BF%BF%F0%90%80%80%F4%8F%BF%BF",
      "\ud800",
      "\udfff",
      "\ud800%20\udc00",
      "%41\ud800%E6%B1%89\udfff",
      "\ud800%",
      "x".repeat(65_536),
      "x".repeat(65_536) + "%2b",
      "%61".repeat(30_000),
      "/中%20😀/%EF%BB%BF".repeat(4_096),
      "a%2F".repeat(4_096) + "%ED%A0%80",
    ])
      check(input);

    for (const length of [63, 64, 65, 127, 128, 129]) {
      const prefix = "x".repeat(length - 1) + "\ud800";
      for (const suffix of ["%2b", "%E6%B1%89", "%F0%9F%9A%80", "%EF%BB%BF", "%5", "%ED%A0%80"]) {
        check(prefix + suffix);
        check(prefix + suffix + "\udc00");
      }
    }
  });

  test("malformed percent triplets and UTF-8 sequences", () => {
    for (const input of [
      "%",
      "%0",
      "%2G",
      "%GG",
      "%+1",
      "% 0",
      "%%20",
      "%0%20",
      "%u0041",
      "%ＦＡ",
      "%\u0134\u0131",
      "%4\u0141",
      "%\u01004",
      "%20%",
      "%80",
      "%BF",
      "%C0%AF",
      "%C1%BF",
      "%C2",
      "%C2A9",
      "%C2%7F",
      "%C2©",
      "%DF%C0",
      "%E0%9F%BF",
      "%E0%A0",
      "%ED%A0%80",
      "%ED%BF%BF",
      "%F0%8F%BF%BF",
      "%F0%90%80",
      "%F0%90%80%G0",
      "%F4%90%80%80",
      "%F5%80%80%80",
      "%F8%88%80%80%80",
      "%FE%FF",
      "%EF%BF%BD%80",
    ]) {
      check(input);
      check(`前%41/${input}/after`);
    }
  });

  test("all one-byte and two-byte escaped combinations", () => {
    const escapes = Array.from({ length: 256 }, (_, byte) => escapeByte(byte));
    for (const first of escapes) {
      check(first);
      for (const second of escapes) check(first + second);
    }
  });

  test("deterministic mixed strings, valid scalars, and three- and four-byte sequences", () => {
    let state = 0x97bb31a5;
    function random(): number {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      return state >>> 0;
    }

    const tokens = [
      "%",
      "%0",
      "%gz",
      "%FF",
      "%41",
      "%2B",
      "%25",
      "%EF%BB%BF",
      "中",
      "😀",
      "+",
      "/",
    ];
    for (let sample = 0; sample < 12_000; sample++) {
      let mixed = "";
      for (let i = random() % 14; i > 0; i--) {
        const kind = random() % 4;
        const scalar = random() % 0x110000;
        if (kind === 0) mixed += String.fromCharCode(random() & 0xffff);
        else if (kind === 1) mixed += tokens[random() % tokens.length];
        else if (kind === 2) mixed += escapeByte(random() & 0xff);
        else if (scalar < 0xd800 || scalar > 0xdfff) {
          mixed += encodeURIComponent(String.fromCodePoint(scalar));
        }
      }
      check(mixed);
      const scalar = random() % 0x110000;
      if (scalar < 0xd800 || scalar > 0xdfff) {
        check(`前/%41${encodeURIComponent(String.fromCodePoint(scalar))}+%3f`);
      }

      const first = 0xe0 + (random() % 24);
      let escaped = escapeByte(first);
      for (let i = first < 0xf0 ? 2 : 3; i > 0; i--) {
        escaped += escapeByte(0x80 + (random() % 64));
      }
      check(escaped);
    }
  });

  test("ordinary JavaScript argument coercion when called outside the TypeScript signature", () => {
    for (const input of [undefined, null, false, 10, 1n, Symbol("%20"), new String("%42")]) {
      check(input as string);
    }
    function input() {
      return {
        [Symbol.toPrimitive](hint: string) {
          return hint === "string" ? "%2B" : "%";
        },
      };
    }
    check(input() as unknown as string);
    check({
      toString() {
        throw new RangeError("coercion");
      },
    } as unknown as string);
  });
});
