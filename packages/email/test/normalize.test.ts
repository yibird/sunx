import { describe, expect, test } from "bun:test";
import type { EmailMessage } from "../src/contracts.ts";
import { EmailValidationError } from "../src/errors.ts";
import { assertNoHeaderInjection } from "../src/normalize/validation.ts";
import {
  encodeBytesToBase64,
  inferAttachmentContentType,
  normalizeAttachments,
} from "../src/normalize/attachments.ts";
import { formatAddress, normalizeAddress, normalizeAddressList } from "../src/normalize/address.ts";
import { mergeHeaders, normalizeHeaders, normalizeTags } from "../src/normalize/headers.ts";
import { normalizeMessage } from "../src/normalize/message.ts";

describe("address parsing, validation, and formatting", () => {
  test("parses plain, angle-bracket, quoted display name, and object addresses", () => {
    expect(normalizeAddress("alice@example.com")).toEqual({ address: "alice@example.com" });
    expect(normalizeAddress("<alice@example.com>")).toEqual({ address: "alice@example.com" });
    expect(normalizeAddress("Alice Smith <alice@example.com>")).toEqual({
      name: "Alice Smith",
      address: "alice@example.com",
    });
    expect(normalizeAddress('"Smith, Alice" <alice@example.com>')).toEqual({
      name: "Smith, Alice",
      address: "alice@example.com",
    });
    expect(normalizeAddress('"Alice \\"Ace\\" Smith" <alice@example.com>')).toEqual({
      name: 'Alice "Ace" Smith',
      address: "alice@example.com",
    });
    expect(normalizeAddress({ name: "Sunx 通知", address: "no-reply@example.com" })).toEqual({
      name: "Sunx 通知",
      address: "no-reply@example.com",
    });
    expect(normalizeAddress({ name: "   ", address: "no-reply@example.com" })).toEqual({
      address: "no-reply@example.com",
    });
    expect(Object.isFrozen(normalizeAddress("alice@example.com"))).toBe(true);
  });

  test("formats addresses with RFC 5322 display name quoting when needed", () => {
    expect(formatAddress({ address: "a@example.com" })).toBe("a@example.com");
    expect(formatAddress({ name: "Alice Smith", address: "a@example.com" })).toBe(
      "Alice Smith <a@example.com>",
    );
    expect(formatAddress({ name: "Sunx 通知", address: "a@example.com" })).toBe(
      "Sunx 通知 <a@example.com>",
    );
    expect(formatAddress({ name: "Smith, Alice", address: "a@example.com" })).toBe(
      '"Smith, Alice" <a@example.com>',
    );
    expect(formatAddress({ name: "Dr. Alice", address: "a@example.com" })).toBe(
      '"Dr. Alice" <a@example.com>',
    );
    expect(formatAddress({ name: 'Alice "Ace" \\Ops', address: "a@example.com" })).toBe(
      '"Alice \\"Ace\\" \\\\Ops" <a@example.com>',
    );
  });

  test("rejects malformed email addresses and invalid shapes", () => {
    const invalidInputs: unknown[] = [
      "",
      "   ",
      "not-an-email",
      "a@b@c.com",
      "@example.com",
      "user@",
      "user@localhost",
      ".user@example.com",
      "user.@example.com",
      "us..er@example.com",
      "user@-example.com",
      "user@example-.com",
      "user@exam..ple.com",
      "user@example.123",
      "user@example.c",
      "user name@example.com",
      "Alice <alice@example.com> extra",
      "Alice <alice@example.com",
      '"Unmatched <alice@example.com>',
      '"Trailing \\" <alice@example.com>',
      '"Bad "quote"" <alice@example.com>',
      `${"a".repeat(65)}@example.com`,
      { address: "Name <alice@example.com>" },
      { address: 123 },
      { name: 123, address: "alice@example.com" },
      null,
      123,
      ["alice@example.com"],
    ];

    for (const bad of invalidInputs) {
      expect(() => normalizeAddress(bad as never)).toThrow(EmailValidationError);
    }
  });

  test("normalizes single and array address lists", () => {
    expect(normalizeAddressList(undefined, "to")).toEqual([]);
    expect(normalizeAddressList([], "to")).toEqual([]);
    expect(normalizeAddressList("a@example.com", "to")).toEqual([{ address: "a@example.com" }]);
    const list = normalizeAddressList(
      ["a@example.com", { name: "B", address: "b@example.com" }],
      "to",
    );
    expect(list).toEqual([{ address: "a@example.com" }, { name: "B", address: "b@example.com" }]);
    expect(Object.isFrozen(list)).toBe(true);
  });
});

describe("CRLF / NUL header injection protection", () => {
  test("assertNoHeaderInjection rejects CR, LF, NUL, and non-strings", () => {
    expect(() => assertNoHeaderInjection("safe value", "subject")).not.toThrow();
    expect(() => assertNoHeaderInjection("line1\r\nBcc: evil@example.com", "subject")).toThrow(
      EmailValidationError,
    );
    expect(() => assertNoHeaderInjection("line1\nline2", "subject")).toThrow(EmailValidationError);
    expect(() => assertNoHeaderInjection("abc\0def", "subject")).toThrow(EmailValidationError);
    expect(() => assertNoHeaderInjection(42 as never, "subject")).toThrow(EmailValidationError);
  });

  test("rejects header injection across addresses, display names, subject, headers, attachments, tags, and idempotencyKey", async () => {
    const base = {
      from: "sender@example.com",
      to: "user@example.com",
      subject: "Hello",
      text: "Body",
    };

    const attackCases: readonly EmailMessage[] = [
      { ...base, from: "sender@example.com\r\nBcc: evil@example.com" },
      { ...base, from: { name: "Evil\nName", address: "sender@example.com" } },
      { ...base, to: "user@example.com\r\nCc: evil@example.com" },
      { ...base, cc: ["cc@example.com\0"] },
      { ...base, bcc: [{ name: "Bad\rName", address: "bcc@example.com" }] },
      { ...base, replyTo: "reply@example.com\nX-Evil: 1" },
      { ...base, subject: "Reset Password\r\nBcc: evil@example.com" },
      { ...base, headers: { "X-Custom\r\nInjected": "1" } },
      { ...base, headers: { "X-Custom": "ok\r\nX-Injected: yes" } },
      { ...base, headers: { "Bad Header Name": "value" } },
      { ...base, headers: { "X-Colon:Name": "value" } },
      { ...base, attachments: [{ filename: "a.txt\r\nX-Bad: 1", content: "hi" }] },
      {
        ...base,
        attachments: [{ filename: "a.txt", content: "hi", contentType: "text/plain\nX-Bad: 1" }],
      },
      { ...base, attachments: [{ filename: "a.txt", content: "hi", cid: "logo\0id" }] },
      { ...base, tags: [{ name: "env\nprod", value: "1" }] },
      { ...base, tags: [{ name: "env", value: "prod\r\n" }] },
      { ...base, idempotencyKey: "key-1\r\nX-Evil: true" },
    ];

    for (const attack of attackCases) {
      let caught: unknown;
      try {
        await normalizeMessage(attack);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(EmailValidationError);
      expect((caught as EmailValidationError).name).toBe("EmailValidationError");
    }
  });
});

describe("headers, tags, and attachment normalization", () => {
  test("normalizes and case-insensitively merges headers", () => {
    expect(normalizeHeaders(undefined)).toEqual({});
    expect(normalizeHeaders({})).toEqual({});
    const normalized = normalizeHeaders({ "X-App": "sunx", "x-app": "sunx-2", "X-Env": "test" });
    expect(normalized).toEqual({ "x-app": "sunx-2", "X-Env": "test" });
    expect(Object.isFrozen(normalized)).toBe(true);

    const merged = mergeHeaders({ "X-App": "default", "X-Keep": "1" }, { "x-app": "override" });
    expect(merged).toEqual({ "X-Keep": "1", "x-app": "override" });

    // 空合并快速路径：另一侧已冻结时直接复用引用，零额外分配
    expect(mergeHeaders(normalized, undefined)).toBe(normalized);
    expect(mergeHeaders(normalized, {})).toBe(normalized);
    expect(mergeHeaders(undefined, normalized)).toBe(normalized);
    expect(mergeHeaders({}, normalized)).toBe(normalized);
    expect(mergeHeaders(undefined, undefined)).toEqual({});

    // 零拷贝 Base64 编码正确处理非零 byteOffset 子视图与空子视图
    const backing = new Uint8Array([0xaa, 0xbb, 72, 101, 108, 108, 111, 0xcc, 0xdd]);
    const sliced = backing.subarray(2, 7);
    expect(sliced.byteOffset).toBe(2);
    expect(sliced.byteLength).toBe(5);
    expect(encodeBytesToBase64(sliced)).toBe(Buffer.from("Hello").toString("base64"));
    expect(encodeBytesToBase64(backing.subarray(4, 4))).toBe("");

    expect(() => normalizeHeaders([] as never)).toThrow(EmailValidationError);
    expect(() => normalizeHeaders({ "X-Num": 123 as never })).toThrow(EmailValidationError);
  });

  test("normalizes tags and validates invalid tag inputs", () => {
    expect(normalizeTags(undefined)).toEqual([]);
    expect(normalizeTags([])).toEqual([]);
    const tags = normalizeTags([{ name: " category ", value: " welcome " }]);
    expect(tags).toEqual([{ name: "category", value: "welcome" }]);
    expect(Object.isFrozen(tags)).toBe(true);

    expect(() => normalizeTags("bad" as never)).toThrow(EmailValidationError);
    expect(() => normalizeTags([null as never])).toThrow(EmailValidationError);
    expect(() => normalizeTags([{ name: " ", value: "v" }])).toThrow(EmailValidationError);
    expect(() => normalizeTags([{ name: "k", value: " " }])).toThrow(EmailValidationError);
    expect(() => normalizeTags([{ name: 1 as never, value: "v" }])).toThrow(EmailValidationError);
    expect(() => normalizeTags([{ name: "k", value: 1 as never }])).toThrow(EmailValidationError);
  });

  test("normalizes all attachment content types, infers MIME, isolates copies, and enforces limits", async () => {
    const sourceBytes = new Uint8Array([1, 2, 3]);
    const arrayBuffer = new Uint8Array([4, 5]).buffer;
    const viewBacking = new Uint8Array([10, 20, 30, 40]);
    const dataView = new DataView(viewBacking.buffer, 1, 2);
    const blob = new Blob(["blob-data"], { type: "text/plain" });

    const normalized = await normalizeAttachments([
      { filename: "note.txt", content: "hello" },
      {
        filename: "encoded.bin",
        content: Buffer.from("abc").toString("base64"),
        encoding: "base64",
      },
      { filename: "raw.png", content: sourceBytes, cid: "img-1" },
      { filename: "buf.pdf", content: arrayBuffer },
      { filename: "slice.unknownext", content: dataView },
      { filename: "README", content: blob, contentType: "text/plain; charset=utf-8" },
    ]);

    expect(normalized).toHaveLength(6);
    expect(normalized[0]?.contentType).toBe("text/plain; charset=utf-8");
    expect(new TextDecoder().decode(normalized[0]!.content)).toBe("hello");
    expect(new TextDecoder().decode(normalized[1]!.content)).toBe("abc");
    expect(normalized[1]?.contentType).toBe("application/octet-stream");

    // 验证 Uint8Array 独立拷贝：修改原始缓冲区不影响已规范化附件。
    sourceBytes[0] = 99;
    expect(Array.from(normalized[2]!.content)).toEqual([1, 2, 3]);
    expect(normalized[2]?.contentType).toBe("image/png");
    expect(normalized[2]?.cid).toBe("img-1");

    expect(Array.from(normalized[3]!.content)).toEqual([4, 5]);
    expect(normalized[3]?.contentType).toBe("application/pdf");
    expect(Array.from(normalized[4]!.content)).toEqual([20, 30]);
    expect(normalized[4]?.contentType).toBe("application/octet-stream");
    expect(new TextDecoder().decode(normalized[5]!.content)).toBe("blob-data");
    expect(inferAttachmentContentType(".hidden")).toBe("application/octet-stream");

    // 附件数量上限
    await expect(
      normalizeAttachments(
        [
          { filename: "1.txt", content: "a" },
          { filename: "2.txt", content: "b" },
        ],
        { maxAttachments: 1, maxTotalAttachmentBytes: 1024 },
      ),
    ).rejects.toThrow(EmailValidationError);

    // 附件总字节上限
    await expect(
      normalizeAttachments(
        [
          { filename: "1.txt", content: "123456" },
          { filename: "2.txt", content: "7890" },
        ],
        { maxAttachments: 10, maxTotalAttachmentBytes: 8 },
      ),
    ).rejects.toThrow(EmailValidationError);

    // 非法 base64、非法编码与非法字段
    await expect(
      normalizeAttachments([
        { filename: "bad.bin", content: "!!!not-base64!!!", encoding: "base64" },
      ]),
    ).rejects.toThrow(EmailValidationError);
    await expect(
      normalizeAttachments([{ filename: "bad.bin", content: "hi", encoding: "hex" as never }]),
    ).rejects.toThrow(EmailValidationError);
    await expect(
      normalizeAttachments([
        { filename: "bad.bin", content: new Uint8Array([1]), encoding: "hex" as never },
      ]),
    ).rejects.toThrow(EmailValidationError);
    await expect(normalizeAttachments([{ filename: "   ", content: "hi" }])).rejects.toThrow(
      EmailValidationError,
    );
    await expect(
      normalizeAttachments([{ filename: "a.txt", content: "hi", contentType: "   " }]),
    ).rejects.toThrow(EmailValidationError);
    await expect(
      normalizeAttachments([{ filename: "a.txt", content: "hi", cid: "   " }]),
    ).rejects.toThrow(EmailValidationError);
    await expect(
      normalizeAttachments([{ filename: "a.txt", content: 123 as never }]),
    ).rejects.toThrow(EmailValidationError);
    await expect(normalizeAttachments("bad" as never)).rejects.toThrow(EmailValidationError);
    await expect(normalizeAttachments([null as never])).rejects.toThrow(EmailValidationError);
  });
});

describe("normalizeMessage & overrideTo safety redirection", () => {
  test("rejects missing sender, recipients, subject, body, and invalid auxiliary fields", async () => {
    await expect(normalizeMessage(null as never)).rejects.toThrow(EmailValidationError);
    await expect(
      normalizeMessage({ to: "a@example.com", subject: "Hi", text: "Hello" }),
    ).rejects.toThrow(EmailValidationError);
    await expect(
      normalizeMessage({ from: "f@example.com", to: [], subject: "Hi", text: "Hello" }),
    ).rejects.toThrow(EmailValidationError);
    await expect(
      normalizeMessage({
        from: "f@example.com",
        to: "a@example.com",
        subject: "   ",
        text: "Hello",
      }),
    ).rejects.toThrow(EmailValidationError);
    await expect(
      normalizeMessage({ from: "f@example.com", to: "a@example.com", subject: "Hi" } as never),
    ).rejects.toThrow(EmailValidationError);
    await expect(
      normalizeMessage({
        from: "f@example.com",
        to: "a@example.com",
        subject: "Hi",
        text: "",
        html: "",
      }),
    ).rejects.toThrow(EmailValidationError);
    await expect(
      normalizeMessage({
        from: "f@example.com",
        to: "a@example.com",
        subject: "Hi",
        text: 1 as never,
      }),
    ).rejects.toThrow(EmailValidationError);
    await expect(
      normalizeMessage({
        from: "f@example.com",
        to: "a@example.com",
        subject: "Hi",
        html: 1 as never,
      }),
    ).rejects.toThrow(EmailValidationError);
    await expect(
      normalizeMessage({
        from: "f@example.com",
        to: "a@example.com",
        subject: "Hi",
        text: "ok",
        idempotencyKey: "   ",
      }),
    ).rejects.toThrow(EmailValidationError);
    await expect(
      normalizeMessage({
        from: "f@example.com",
        to: "a@example.com",
        subject: "Hi",
        text: "ok",
        signal: {} as never,
      }),
    ).rejects.toThrow(EmailValidationError);
    await expect(
      normalizeMessage({
        from: "f@example.com",
        to: "a@example.com",
        subject: "Hi",
        text: "ok",
        transportOptions: [] as never,
      }),
    ).rejects.toThrow(EmailValidationError);
  });

  test("applies overrideTo redirection and preserves original To/Cc/Bcc headers", async () => {
    const redirected = await normalizeMessage(
      {
        to: [{ name: "Real User", address: "real@example.com" }, "second@example.com"],
        cc: ["boss@example.com"],
        bcc: ["audit@example.com"],
        subject: "Invoice",
        text: "Amount due",
      },
      {
        from: normalizeAddress("no-reply@example.com"),
        overrideTo: normalizeAddressList("qa-sandbox@example.com", "overrideTo"),
      },
    );

    expect(redirected.to).toEqual([{ address: "qa-sandbox@example.com" }]);
    expect(redirected.cc).toEqual([]);
    expect(redirected.bcc).toEqual([]);
    expect(redirected.headers["X-Sunx-Original-To"]).toBe(
      "Real User <real@example.com>, second@example.com",
    );
    expect(redirected.headers["X-Sunx-Original-Cc"]).toBe("boss@example.com");
    expect(redirected.headers["X-Sunx-Original-Bcc"]).toBe("audit@example.com");

    // 无 cc/bcc 时不额外写入空的 X-Sunx-Original-Cc / Bcc 头
    const redirectedNoCc = await normalizeMessage(
      {
        to: "only-to@example.com",
        subject: "Ping",
        html: "<p>Pong</p>",
      },
      {
        from: normalizeAddress("no-reply@example.com"),
        overrideTo: normalizeAddressList("qa-sandbox@example.com", "overrideTo"),
      },
    );
    expect(redirectedNoCc.headers["X-Sunx-Original-To"]).toBe("only-to@example.com");
    expect(redirectedNoCc.headers["X-Sunx-Original-Cc"]).toBeUndefined();
    expect(redirectedNoCc.headers["X-Sunx-Original-Bcc"]).toBeUndefined();
  });
});
