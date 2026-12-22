import { describe, expect, test } from "bun:test";
import {
  EmailCapabilityError,
  EmailClosedError,
  EmailConfigurationError,
  EmailTransportError,
  MemoryEmailTransport,
} from "../index.ts";
import { normalizeMessage } from "../src/normalize/message.ts";
import { ResendEmailTransport } from "../src/transports/resend.ts";
import {
  SmtpEmailTransport,
  type SmtpMailOptions,
  type SmtpTransporterLike,
} from "../src/transports/smtp/index.ts";
import { WebhookEmailTransport } from "../src/transports/webhook.ts";

async function makeNormalized(overrides: Partial<Parameters<typeof normalizeMessage>[0]> = {}) {
  return normalizeMessage({
    from: { name: "Sunx", address: "no-reply@example.com" },
    to: "user@example.com",
    subject: "Test Subject",
    text: "Hello world",
    ...overrides,
  });
}

describe("MemoryEmailTransport", () => {
  test("stores immutable snapshots, searches by recipient across to/cc/bcc, and trims FIFO by maxMessages", async () => {
    const transport = new MemoryEmailTransport({ maxMessages: 2, name: "mem-box" });
    expect(transport.name).toBe("mem-box");
    expect(transport.last()).toBeUndefined();
    expect(transport.findByRecipient("   ")).toEqual([]);

    const attachmentBytes = new Uint8Array([1, 2, 3]);
    const msg1 = await makeNormalized({
      to: "alice@example.com",
      cc: "shared@example.com",
      subject: "First",
      attachments: [{ filename: "a.bin", content: attachmentBytes }],
    });
    const res1 = await transport.send(msg1);
    expect(res1.transport).toBe("mem-box");
    expect(res1.accepted).toEqual(["alice@example.com", "shared@example.com"]);
    expect(Object.isFrozen(transport.outbox)).toBe(true);

    // 校验附件隔离
    attachmentBytes[0] = 99;
    expect(Array.from(transport.last()!.message.attachments[0]!.content)).toEqual([1, 2, 3]);

    const msg2 = await makeNormalized({
      to: "bob@example.com",
      cc: "team-cc@example.com",
      bcc: "AUDIT@EXAMPLE.COM",
      subject: "Second",
    });
    const msg3 = await makeNormalized({
      to: "carol@example.com",
      subject: "Third",
    });
    const batch = await transport.sendBatch([msg2, msg3]);
    expect(batch).toHaveLength(2);

    // maxMessages: 2 应淘汰 First，保留 Second 与 Third
    expect(transport.size).toBe(2);
    expect(transport.outbox.map((r) => r.message.subject)).toEqual(["Second", "Third"]);
    expect(transport.findByRecipient("audit@example.com")).toHaveLength(1);
    expect(transport.findByRecipient("team-cc@example.com")).toHaveLength(1);
    expect(transport.findByRecipient("bob@example.com")).toHaveLength(1);
    expect(transport.findByRecipient("alice@example.com")).toHaveLength(0);

    await transport.verify();
    transport.clear();
    expect(transport.size).toBe(0);

    // 中止信号拒绝发送
    const abortCtrl = new AbortController();
    abortCtrl.abort();
    await expect(
      transport.send(await makeNormalized({ signal: abortCtrl.signal })),
    ).rejects.toThrow(EmailTransportError);

    // close 后拒绝 send / sendBatch / verify
    transport.close();
    await expect(transport.send(msg1)).rejects.toThrow(EmailClosedError);
    await expect(transport.sendBatch([msg1])).rejects.toThrow(EmailClosedError);
    await expect(transport.verify()).rejects.toThrow(EmailClosedError);

    // 配置校验
    expect(() => new MemoryEmailTransport(null as never)).toThrow(EmailConfigurationError);
    expect(() => new MemoryEmailTransport({ name: "" })).toThrow(EmailConfigurationError);
    expect(() => new MemoryEmailTransport({ maxMessages: 0 })).toThrow(EmailConfigurationError);
    expect(() => new MemoryEmailTransport({ maxMessages: -5 })).toThrow(EmailConfigurationError);
    expect(() => new MemoryEmailTransport({ maxMessages: 1.5 })).toThrow(EmailConfigurationError);
    expect(() => new MemoryEmailTransport({ maxMessages: Number.NaN })).toThrow(
      EmailConfigurationError,
    );
    expect(() => new MemoryEmailTransport({ maxMessages: Number.NEGATIVE_INFINITY })).toThrow(
      EmailConfigurationError,
    );
  });

  test("defaults maxMessages to 1000 with FIFO eviction and supports Infinity for unbounded retention", async () => {
    const bounded = new MemoryEmailTransport();
    const unbounded = new MemoryEmailTransport({ maxMessages: Number.POSITIVE_INFINITY });

    for (let i = 0; i < 1_005; i++) {
      const msg = await makeNormalized({ subject: `Mail #${i}` });
      await bounded.send(msg);
      await unbounded.send(msg);
    }

    expect(bounded.size).toBe(1_000);
    expect(bounded.outbox[0]?.message.subject).toBe("Mail #5");
    expect(bounded.last()?.message.subject).toBe("Mail #1004");

    expect(unbounded.size).toBe(1_005);
    expect(unbounded.outbox[0]?.message.subject).toBe("Mail #0");
    expect(unbounded.last()?.message.subject).toBe("Mail #1004");
  });

  test("ring buffer wraps cleanly and enforces maxBytes eviction with accurate usedBytes", async () => {
    const transport = new MemoryEmailTransport({ maxMessages: 3, maxBytes: 1_000 });
    expect(transport.usedBytes).toBe(0);
    for (let i = 0; i < 6; i++) {
      await transport.send(await makeNormalized({ subject: `Ring-${i}`, text: "x".repeat(50) }));
    }
    expect(transport.size).toBe(3);
    expect(transport.outbox.map((r) => r.message.subject)).toEqual(["Ring-3", "Ring-4", "Ring-5"]);
    expect(transport.usedBytes).toBeGreaterThan(0);

    // maxBytes evicts oldest messages while retaining the newest message
    const byteBounded = new MemoryEmailTransport({ maxMessages: 100, maxBytes: 300 });
    await byteBounded.send(await makeNormalized({ subject: "A", text: "a".repeat(120) }));
    await byteBounded.send(await makeNormalized({ subject: "B", text: "b".repeat(120) }));
    const bytesAfterTwo = byteBounded.usedBytes;
    await byteBounded.send(await makeNormalized({ subject: "C", text: "c".repeat(120) }));
    expect(byteBounded.usedBytes).toBeLessThanOrEqual(bytesAfterTwo);
    expect(byteBounded.size).toBe(2);
    expect(byteBounded.outbox.map((r) => r.message.subject)).toEqual(["B", "C"]);

    byteBounded.clear();
    expect(byteBounded.usedBytes).toBe(0);
    expect(() => new MemoryEmailTransport({ maxBytes: 0 })).toThrow(EmailConfigurationError);
    expect(() => new MemoryEmailTransport({ maxBytes: 1.5 })).toThrow(EmailConfigurationError);
  });
});

describe("ResendEmailTransport", () => {
  test("sends single email with attachments, tags, reply_to, headers, idempotency key, and transportOptions", async () => {
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;

    const transport = new ResendEmailTransport({
      apiKey: "re_test_123",
      baseUrl: "https://api.resend.test/",
      fetch: async (input, init) => {
        capturedUrl = String(input);
        capturedInit = init;
        return new Response(JSON.stringify({ id: "re_msg_1" }), { status: 200 });
      },
    });

    const msg = await makeNormalized({
      to: ["a@example.com", { name: "Bob", address: "b@example.com" }],
      cc: ["cc@example.com"],
      bcc: ["bcc@example.com"],
      replyTo: ["reply1@example.com", "reply2@example.com"],
      html: "<p>Hello</p>",
      headers: { "X-Trace": "t-1" },
      tags: [{ name: "env", value: "prod" }],
      attachments: [{ filename: "doc.txt", content: "hello", cid: "cid-1" }],
      idempotencyKey: "idem-001",
      transportOptions: { scheduled_at: "2026-12-08T00:00:00Z" },
    });

    const result = await transport.send(msg);
    expect(result.id).toBe("re_msg_1");
    expect(result.transport).toBe("resend");
    expect(result.accepted).toEqual([
      "a@example.com",
      "b@example.com",
      "cc@example.com",
      "bcc@example.com",
    ]);
    expect(capturedUrl).toBe("https://api.resend.test/emails");

    const reqHeaders = capturedInit?.headers as Record<string, string>;
    expect(reqHeaders.Authorization).toBe("Bearer re_test_123");
    expect(reqHeaders["Idempotency-Key"]).toBe("idem-001");

    const body = JSON.parse(String(capturedInit?.body)) as Record<string, unknown>;
    expect(body.from).toBe("Sunx <no-reply@example.com>");
    expect(body.reply_to).toEqual(["reply1@example.com", "reply2@example.com"]);
    expect(body.scheduled_at).toBe("2026-12-08T00:00:00Z");
    expect(body.attachments).toEqual([
      {
        filename: "doc.txt",
        content: Buffer.from("hello").toString("base64"),
        content_type: "text/plain; charset=utf-8",
        content_id: "cid-1",
      },
    ]);
    expect(body.tags).toEqual([{ name: "env", value: "prod" }]);
  });

  test("zero-copy base64 encodes sliced Uint8Array subarray with non-zero byteOffset and unrefs timeout timer", async () => {
    const backing = new Uint8Array([0x00, 0x11, 83, 117, 110, 120, 0x22, 0x33]); // [2..6) = "Sunx"
    const subarray = backing.subarray(2, 6);
    expect(subarray.byteOffset).toBe(2);
    expect(subarray.byteLength).toBe(4);

    let capturedBody = "";
    let unrefCount = 0;
    const origSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      const handle = origSetTimeout(...args);
      const origUnref = handle.unref?.bind(handle);
      handle.unref = () => {
        unrefCount++;
        return origUnref ? origUnref() : handle;
      };
      return handle;
    }) as typeof setTimeout;

    try {
      const transport = new ResendEmailTransport({
        apiKey: "re_slice_key",
        fetch: async (_input, init) => {
          capturedBody = String(init?.body ?? "");
          return new Response(JSON.stringify({ id: "re_slice_1" }), { status: 200 });
        },
      });

      const base = await makeNormalized();
      const slicedMsg = Object.freeze({
        ...base,
        attachments: Object.freeze([
          Object.freeze({
            filename: "slice.txt",
            content: subarray,
            contentType: "text/plain",
          }),
        ]),
      });

      const result = await transport.send(slicedMsg);
      expect(result.id).toBe("re_slice_1");
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }

    const parsed = JSON.parse(capturedBody) as {
      attachments: Array<{ filename: string; content: string; content_type: string }>;
    };
    expect(parsed.attachments).toEqual([
      {
        filename: "slice.txt",
        content: Buffer.from("Sunx").toString("base64"),
        content_type: "text/plain",
      },
    ]);
    expect(unrefCount).toBe(1);
  });

  test("sendBatch chunks at Resend 100-item limit with indexed idempotency keys", async () => {
    const chunkSizes: number[] = [];
    const chunkKeys: Array<string | undefined> = [];

    const transport = new ResendEmailTransport({
      apiKey: "re_batch_key",
      fetch: async (_input, init) => {
        const items = JSON.parse(String(init?.body)) as unknown[];
        chunkSizes.push(items.length);
        const headers = init?.headers as Record<string, string>;
        chunkKeys.push(headers["Idempotency-Key"]);
        return new Response(
          JSON.stringify({
            data: items.map((_, idx) => ({ id: `re_${chunkSizes.length}_${idx}` })),
          }),
          { status: 200 },
        );
      },
    });

    expect(await transport.sendBatch([])).toEqual([]);

    const messages = await Promise.all(
      Array.from({ length: 205 }, (_, idx) =>
        makeNormalized({
          to: `u${idx}@example.com`,
          subject: `Batch ${idx}`,
          idempotencyKey: idx % 100 === 0 ? "batch-key" : undefined,
        }),
      ),
    );
    const results = await transport.sendBatch(messages);
    expect(results).toHaveLength(205);
    expect(chunkSizes).toEqual([100, 100, 5]);
    expect(chunkKeys).toEqual(["batch-key:0", "batch-key:1", "batch-key:2"]);
  });

  test("ResendEmailTransport.sendBatch attaches stable per-chunk idempotency keys and partial results on failure", async () => {
    const seenKeys: Array<string | undefined> = [];
    let callIndex = 0;
    const transport = new ResendEmailTransport({
      apiKey: "re_batch_partial",
      fetch: async (_input, init) => {
        const idx = callIndex++;
        const items = JSON.parse(String(init?.body)) as unknown[];
        seenKeys.push((init?.headers as Record<string, string>)["Idempotency-Key"]);
        if (idx === 1) {
          return new Response(JSON.stringify({ message: "rate limit" }), { status: 429 });
        }
        return new Response(
          JSON.stringify({ data: items.map((_, i) => ({ id: `c${idx}_${i}` })) }),
          { status: 200 },
        );
      },
    });
    const messages = await Promise.all(
      Array.from({ length: 150 }, (_, idx) =>
        makeNormalized({ to: `u${idx}@example.com`, subject: `B${idx}` }),
      ),
    );
    let caught: unknown;
    try {
      await transport.sendBatch(messages);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(EmailTransportError);
    const err = caught as EmailTransportError;
    expect(err.retryable).toBe(true);
    expect(err.statusCode).toBe(429);
    expect(err.results).toHaveLength(100);
    expect(seenKeys[0]).toBeTruthy();
    expect(seenKeys[1]).toBeTruthy();
    expect(seenKeys[0]).not.toBe(seenKeys[1]);
  });

  test("classifies 429, 5xx, 408, network, timeout as retryable and 4xx, caller abort, bad JSON as non-retryable", async () => {
    const msg = await makeNormalized();

    const makeWithStatus = (status: number, body: string) =>
      new ResendEmailTransport({
        apiKey: "re_key",
        fetch: async () => new Response(body, { status }),
      });

    // 429 retryable
    let err429: unknown;
    try {
      await makeWithStatus(429, JSON.stringify({ message: "Too many requests" })).send(msg);
    } catch (err) {
      err429 = err;
    }
    expect(err429).toBeInstanceOf(EmailTransportError);
    expect((err429 as EmailTransportError).retryable).toBe(true);
    expect((err429 as EmailTransportError).statusCode).toBe(429);

    // 503 retryable
    let err503: unknown;
    try {
      await makeWithStatus(503, "Service Unavailable").send(msg);
    } catch (err) {
      err503 = err;
    }
    expect((err503 as EmailTransportError).retryable).toBe(true);
    expect((err503 as EmailTransportError).statusCode).toBe(503);

    // 400 non-retryable
    let err400: unknown;
    try {
      await makeWithStatus(400, JSON.stringify({ error: "Invalid domain" })).send(msg);
    } catch (err) {
      err400 = err;
    }
    expect((err400 as EmailTransportError).retryable).toBe(false);
    expect((err400 as EmailTransportError).statusCode).toBe(400);

    // Empty error body
    await expect(makeWithStatus(422, "").send(msg)).rejects.toThrow(EmailTransportError);

    // Network failure -> retryable: true
    const netTransport = new ResendEmailTransport({
      apiKey: "re_key",
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
    });
    let netErr: unknown;
    try {
      await netTransport.send(msg);
    } catch (err) {
      netErr = err;
    }
    expect((netErr as EmailTransportError).retryable).toBe(true);

    // Timeout -> retryable: true
    const slowTransport = new ResendEmailTransport({
      apiKey: "re_key",
      timeoutMs: 25,
      fetch: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    });
    let timeoutErr: unknown;
    try {
      await slowTransport.send(msg);
    } catch (err) {
      timeoutErr = err;
    }
    expect((timeoutErr as EmailTransportError).retryable).toBe(true);

    // Caller AbortSignal -> retryable: false
    const callerAbort = new AbortController();
    const abortTransport = new ResendEmailTransport({
      apiKey: "re_key",
      timeoutMs: 5_000,
      fetch: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    });
    setTimeout(() => callerAbort.abort(new Error("caller aborted")), 15);
    let callerErr: unknown;
    try {
      await abortTransport.send(await makeNormalized({ signal: callerAbort.signal }));
    } catch (err) {
      callerErr = err;
    }
    expect((callerErr as EmailTransportError).retryable).toBe(false);

    // Pre-aborted signal
    await expect(
      abortTransport.send(await makeNormalized({ signal: callerAbort.signal })),
    ).rejects.toThrow(EmailTransportError);

    // Invalid JSON / missing id / mismatched batch length
    await expect(
      new ResendEmailTransport({
        apiKey: "re_key",
        fetch: async () => new Response("not-json", { status: 200 }),
      }).send(msg),
    ).rejects.toThrow(EmailTransportError);

    await expect(
      new ResendEmailTransport({
        apiKey: "re_key",
        fetch: async () => new Response(JSON.stringify({}), { status: 200 }),
      }).send(msg),
    ).rejects.toThrow(EmailTransportError);

    await expect(
      new ResendEmailTransport({
        apiKey: "re_key",
        fetch: async () => new Response(JSON.stringify({ data: [] }), { status: 200 }),
      }).sendBatch([msg]),
    ).rejects.toThrow(EmailTransportError);

    await expect(
      new ResendEmailTransport({
        apiKey: "re_key",
        fetch: async () => new Response(JSON.stringify([{ id: "" }]), { status: 200 }),
      }).sendBatch([msg]),
    ).rejects.toThrow(EmailTransportError);

    // 配置校验
    expect(() => new ResendEmailTransport(null as never)).toThrow(EmailConfigurationError);
    expect(() => new ResendEmailTransport({ apiKey: "" })).toThrow(EmailConfigurationError);
    expect(() => new ResendEmailTransport({ apiKey: "bad\r\nkey" })).toThrow(
      EmailConfigurationError,
    );
    expect(() => new ResendEmailTransport({ apiKey: "k", baseUrl: "ftp://bad" })).toThrow(
      EmailConfigurationError,
    );
    expect(() => new ResendEmailTransport({ apiKey: "k", baseUrl: "not-a-url" })).toThrow(
      EmailConfigurationError,
    );
    expect(() => new ResendEmailTransport({ apiKey: "k", timeoutMs: 0 })).toThrow(
      EmailConfigurationError,
    );
    expect(() => new ResendEmailTransport({ apiKey: "k", fetch: "no" as never })).toThrow(
      EmailConfigurationError,
    );
    expect(() => new ResendEmailTransport({ apiKey: "k", name: "  " })).toThrow(
      EmailConfigurationError,
    );
  });
});

describe("WebhookEmailTransport", () => {
  test("serializes message with base64 attachments, invokes sign hook, and extracts response id", async () => {
    let seenMethod = "";
    let seenHeaders: Record<string, string> = {};
    let seenBody = "";

    const transport = new WebhookEmailTransport({
      url: "https://hooks.example.test/mail",
      method: "PUT",
      headers: { "X-Static": "v1" },
      sign: async (body) => ({
        "X-Signature": `len:${body.length}`,
      }),
      fetch: async (_input, init) => {
        seenMethod = init?.method ?? "";
        seenHeaders = (init?.headers ?? {}) as Record<string, string>;
        seenBody = String(init?.body ?? "");
        return new Response(JSON.stringify({ messageId: "whk-custom-99" }), { status: 200 });
      },
    });

    const msg = await makeNormalized({
      attachments: [{ filename: "pic.png", content: new Uint8Array([9, 8, 7]), cid: "logo" }],
      idempotencyKey: "whk-idem-1",
      transportOptions: { priority: "high" },
    });

    const result = await transport.send(msg);
    expect(result.id).toBe("whk-custom-99");
    expect(result.transport).toBe("webhook");
    expect(seenMethod).toBe("PUT");
    expect(seenHeaders["X-Static"]).toBe("v1");
    expect(seenHeaders["Idempotency-Key"]).toBe("whk-idem-1");
    expect(seenHeaders["X-Signature"]).toBe(`len:${seenBody.length}`);

    const parsed = JSON.parse(seenBody) as {
      attachments: Array<{ filename: string; content: string; contentType: string; cid?: string }>;
      transportOptions: Record<string, unknown>;
    };
    expect(parsed.attachments).toEqual([
      {
        filename: "pic.png",
        content: Buffer.from([9, 8, 7]).toString("base64"),
        contentType: "image/png",
        cid: "logo",
      },
    ]);
    expect(parsed.transportOptions).toEqual({ priority: "high" });

    // 204 No Content 与 x-message-id header 与纯文本 200
    const headerIdRes = await new WebhookEmailTransport({
      url: "https://hooks.example.test/mail",
      fetch: async () => new Response(null, { status: 204, headers: { "x-message-id": "hdr-1" } }),
    }).send(msg);
    expect(headerIdRes.id).toBe("hdr-1");

    const plainOkRes = await new WebhookEmailTransport({
      url: "https://hooks.example.test/mail",
      fetch: async () => new Response("ACCEPTED", { status: 200 }),
    }).send(msg);
    expect(plainOkRes.id.startsWith("whk_")).toBe(true);
    expect(plainOkRes.response).toBe("ACCEPTED");
  });

  test("zero-copy base64 encodes sliced subarray, reuses precomputed static headers safely, and unrefs timeout timer", async () => {
    const backing = new Uint8Array([0xff, 0xee, 72, 101, 108, 108, 111, 0xdd]); // [2..7) = "Hello"
    const subarray = backing.subarray(2, 7);
    expect(subarray.byteOffset).toBe(2);
    expect(subarray.byteLength).toBe(5);

    const capturedHeadersList: Array<Record<string, string>> = [];
    let capturedBody = "";
    let unrefCount = 0;
    const origSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      const handle = origSetTimeout(...args);
      const origUnref = handle.unref?.bind(handle);
      handle.unref = () => {
        unrefCount++;
        return origUnref ? origUnref() : handle;
      };
      return handle;
    }) as typeof setTimeout;

    try {
      const transport = new WebhookEmailTransport({
        url: "https://hooks.example.test/mail",
        headers: { "X-Service": "billing", accept: "application/vnd.sunx+json" },
        fetch: async (_input, init) => {
          const hdrs = (init?.headers ?? {}) as Record<string, string>;
          capturedHeadersList.push({ ...hdrs });
          // 验证下游 fetch 修改传入的 headers 副本不会污染预计算静态头
          hdrs["X-Service"] = "mutated-by-fetch";
          capturedBody = String(init?.body ?? "");
          return new Response(JSON.stringify({ id: "whk_slice_1" }), { status: 200 });
        },
      });

      const base = await makeNormalized();
      const slicedMsg = Object.freeze({
        ...base,
        attachments: Object.freeze([
          Object.freeze({
            filename: "slice.bin",
            content: subarray,
            contentType: "application/octet-stream",
          }),
        ]),
      });

      await transport.send(slicedMsg);
      await transport.send(base);
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }

    expect(capturedHeadersList).toEqual([
      {
        "Content-Type": "application/json",
        "X-Service": "billing",
        accept: "application/vnd.sunx+json",
      },
      {
        "Content-Type": "application/json",
        "X-Service": "billing",
        accept: "application/vnd.sunx+json",
      },
    ]);
    expect(unrefCount).toBe(2);

    const parsed = JSON.parse(capturedBody) as {
      attachments: Array<{ filename: string; content: string; contentType: string }>;
    };
    // capturedBody 是第二次发送（base，无附件），改测第一次切片内容需单独捕获：
    expect(parsed.attachments).toEqual([]);

    let sliceBody = "";
    const sliceTransport = new WebhookEmailTransport({
      url: "https://hooks.example.test/mail",
      fetch: async (_input, init) => {
        sliceBody = String(init?.body ?? "");
        return new Response(JSON.stringify({ id: "whk_slice_2" }), { status: 200 });
      },
    });
    const base = await makeNormalized();
    await sliceTransport.send(
      Object.freeze({
        ...base,
        attachments: Object.freeze([
          Object.freeze({
            filename: "slice.bin",
            content: subarray,
            contentType: "application/octet-stream",
          }),
        ]),
      }),
    );
    const parsedSlice = JSON.parse(sliceBody) as {
      attachments: Array<{ filename: string; content: string; contentType: string }>;
    };
    expect(parsedSlice.attachments).toEqual([
      {
        filename: "slice.bin",
        content: Buffer.from("Hello").toString("base64"),
        contentType: "application/octet-stream",
      },
    ]);
  });

  test("handles signing errors, HTTP error classification, timeout, abort, and config validation", async () => {
    const msg = await makeNormalized();

    // sign 抛错 -> retryable: false
    const badSign = new WebhookEmailTransport({
      url: "https://hooks.example.test/mail",
      sign: () => {
        throw new Error("kms down");
      },
      fetch: async () => new Response("{}"),
    });
    let signErr: unknown;
    try {
      await badSign.send(msg);
    } catch (err) {
      signErr = err;
    }
    expect(signErr).toBeInstanceOf(EmailTransportError);
    expect((signErr as EmailTransportError).retryable).toBe(false);

    // 429 retryable vs 403 non-retryable
    let e429: unknown;
    try {
      await new WebhookEmailTransport({
        url: "https://hooks.example.test/mail",
        fetch: async () => new Response(JSON.stringify({ message: "slow down" }), { status: 429 }),
      }).send(msg);
    } catch (err) {
      e429 = err;
    }
    expect((e429 as EmailTransportError).retryable).toBe(true);
    expect((e429 as EmailTransportError).statusCode).toBe(429);

    let e403: unknown;
    try {
      await new WebhookEmailTransport({
        url: "https://hooks.example.test/mail",
        fetch: async () => new Response("Forbidden", { status: 403 }),
      }).send(msg);
    } catch (err) {
      e403 = err;
    }
    expect((e403 as EmailTransportError).retryable).toBe(false);
    expect((e403 as EmailTransportError).statusCode).toBe(403);

    // Network error -> retryable: true
    let netErr: unknown;
    try {
      await new WebhookEmailTransport({
        url: "https://hooks.example.test/mail",
        fetch: async () => {
          throw new Error("ECONNRESET");
        },
      }).send(msg);
    } catch (err) {
      netErr = err;
    }
    expect((netErr as EmailTransportError).retryable).toBe(true);

    // Timeout -> retryable: true
    let timeoutErr: unknown;
    try {
      await new WebhookEmailTransport({
        url: "https://hooks.example.test/mail",
        timeoutMs: 25,
        fetch: (_input, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
          }),
      }).send(msg);
    } catch (err) {
      timeoutErr = err;
    }
    expect((timeoutErr as EmailTransportError).retryable).toBe(true);

    // Caller abort -> retryable: false
    const abortCtrl = new AbortController();
    const abortTransport = new WebhookEmailTransport({
      url: "https://hooks.example.test/mail",
      timeoutMs: 5_000,
      fetch: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    });
    setTimeout(() => abortCtrl.abort(new Error("stop")), 15);
    let abortErr: unknown;
    try {
      await abortTransport.send(await makeNormalized({ signal: abortCtrl.signal }));
    } catch (err) {
      abortErr = err;
    }
    expect((abortErr as EmailTransportError).retryable).toBe(false);

    // Pre-aborted signal
    await expect(
      abortTransport.send(await makeNormalized({ signal: abortCtrl.signal })),
    ).rejects.toThrow(EmailTransportError);

    // 配置校验
    expect(() => new WebhookEmailTransport(null as never)).toThrow(EmailConfigurationError);
    expect(() => new WebhookEmailTransport({ url: "" })).toThrow(EmailConfigurationError);
    expect(() => new WebhookEmailTransport({ url: "not-url" })).toThrow(EmailConfigurationError);
    expect(() => new WebhookEmailTransport({ url: "ws://bad" })).toThrow(EmailConfigurationError);
    expect(
      () => new WebhookEmailTransport({ url: "https://a.test", method: "DELETE" as never }),
    ).toThrow(EmailConfigurationError);
    expect(
      () => new WebhookEmailTransport({ url: "https://a.test", headers: { "X-Bad": "a\r\nb" } }),
    ).toThrow(EmailConfigurationError);
    expect(() => new WebhookEmailTransport({ url: "https://a.test", timeoutMs: -1 })).toThrow(
      EmailConfigurationError,
    );
    expect(() => new WebhookEmailTransport({ url: "https://a.test", fetch: 1 as never })).toThrow(
      EmailConfigurationError,
    );
    expect(() => new WebhookEmailTransport({ url: "https://a.test", sign: 1 as never })).toThrow(
      EmailConfigurationError,
    );
    expect(() => new WebhookEmailTransport({ url: "https://a.test", name: " " })).toThrow(
      EmailConfigurationError,
    );
  });
});

describe("SmtpEmailTransport", () => {
  test("supports injected transporter with ownership control and payload mapping", async () => {
    let seenMail: SmtpMailOptions | undefined;
    let closedCount = 0;

    const injected: SmtpTransporterLike = {
      async sendMail(mail) {
        seenMail = mail;
        return {
          messageId: "<abc@smtp.test>",
          accepted: [{ address: "user@example.com" }],
          rejected: ["bounce@example.com"],
          response: "250 2.0.0 OK",
        };
      },
      async verify() {
        return true;
      },
      close() {
        closedCount++;
      },
    };

    // 默认不拥有外部注入的 transporter
    const borrowed = new SmtpEmailTransport({ transporter: injected, name: "custom-smtp" });
    expect(borrowed.name).toBe("custom-smtp");
    await borrowed.verify();
    const msg = await makeNormalized({
      cc: ["cc@example.com"],
      bcc: ["bcc@example.com"],
      replyTo: ["reply@example.com"],
      html: "<p>Hi</p>",
      headers: { "X-Mailer": "sunx" },
      attachments: [{ filename: "f.txt", content: "data", cid: "c1" }],
      transportOptions: { priority: "high" },
      signal: new AbortController().signal,
    });
    const res = await borrowed.send(msg);
    expect(res.id).toBe("<abc@smtp.test>");
    expect(res.transport).toBe("custom-smtp");
    expect(res.accepted).toEqual(["user@example.com"]);
    expect(res.rejected).toEqual(["bounce@example.com"]);
    expect(seenMail?.from).toBe("Sunx <no-reply@example.com>");
    expect(seenMail?.headers).toEqual({ "X-Mailer": "sunx" });
    expect(seenMail?.attachments?.[0]?.cid).toBe("c1");
    expect(seenMail?.priority).toBe("high");

    // 非中止信号下的 sendMail 失败也能正确清理监听并分类
    const rejectWithSignal = new SmtpEmailTransport({
      transporter: {
        async sendMail() {
          throw Object.assign(new Error("rejected"), { responseCode: 554 });
        },
      },
    });
    await expect(
      rejectWithSignal.send(await makeNormalized({ signal: new AbortController().signal })),
    ).rejects.toThrow(EmailTransportError);

    await borrowed.close();
    expect(closedCount).toBe(0);

    // 显式 ownsTransporter: true 时关闭外部 transporter
    const owned = new SmtpEmailTransport({ transporter: injected, ownsTransporter: true });
    await owned.close();
    await owned.close();
    expect(closedCount).toBe(1);
    await expect(owned.send(msg)).rejects.toThrow(EmailClosedError);
    await expect(owned.verify()).rejects.toThrow(EmailClosedError);
  });

  test("supports lazy createTransport factory (single-flight), url/connection options, verify capability, and close", async () => {
    let created = 0;
    let closed = 0;
    let receivedConfig: unknown;

    const transport = new SmtpEmailTransport({
      host: "smtp.example.test",
      port: 587,
      secure: false,
      pool: true,
      auth: { user: "u", pass: "p" },
      tls: { rejectUnauthorized: true },
      connectionTimeout: 5_000,
      greetingTimeout: 5_000,
      socketTimeout: 10_000,
      createTransport: async (cfg) => {
        created++;
        receivedConfig = cfg;
        await Bun.sleep(10);
        return {
          async sendMail() {
            return {};
          },
          close() {
            closed++;
          },
        };
      },
    });

    const msg = await makeNormalized();
    // 并发首次发送只应调用一次 createTransport
    const [r1, r2] = await Promise.all([transport.send(msg), transport.send(msg)]);
    expect(created).toBe(1);
    expect(r1.id.startsWith("smtp_")).toBe(true);
    expect(r2.accepted).toEqual(["user@example.com"]);
    expect((receivedConfig as Record<string, unknown>).host).toBe("smtp.example.test");
    expect((receivedConfig as Record<string, unknown>).pool).toBe(true);

    // 无 verify() 的 transporter 抛出 EmailCapabilityError
    await expect(transport.verify()).rejects.toThrow(EmailCapabilityError);

    await transport.close();
    expect(closed).toBe(1);

    // url 模式传递连接串
    let seenUrl: unknown;
    const urlTransport = new SmtpEmailTransport({
      url: "smtps://u:p@smtp.example.test:465",
      createTransport: (cfg) => {
        seenUrl = cfg;
        return {
          async sendMail() {
            return { messageId: "url-1" };
          },
        };
      },
    });
    await urlTransport.send(msg);
    expect(seenUrl).toBe("smtps://u:p@smtp.example.test:465");

    // 初始化进行中被 close 时自动关闭并拒绝
    let raceClosed = 0;
    const raceTransport = new SmtpEmailTransport({
      createTransport: async () => {
        await Bun.sleep(25);
        return {
          async sendMail() {
            return { messageId: "never" };
          },
          close() {
            raceClosed++;
          },
        };
      },
    });
    const pendingSend = raceTransport.send(msg);
    await Bun.sleep(5);
    await raceTransport.close();
    await expect(pendingSend).rejects.toThrow(EmailClosedError);
    expect(raceClosed).toBeGreaterThanOrEqual(1);
  });

  test("classifies SMTP 4xx/connection errors as retryable, 5xx/EAUTH/abort as non-retryable, and reports missing peer", async () => {
    const msg = await makeNormalized();

    const runWithError = async (errObj: unknown) => {
      const transport = new SmtpEmailTransport({
        transporter: {
          async sendMail() {
            throw errObj;
          },
          async verify() {
            throw errObj;
          },
        },
      });
      try {
        await transport.send(msg);
      } catch (err) {
        return err as EmailTransportError;
      }
      throw new Error("expected failure");
    };

    // SMTP 421 -> retryable: true
    const err421 = await runWithError(Object.assign(new Error("Busy"), { responseCode: 421 }));
    expect(err421).toBeInstanceOf(EmailTransportError);
    expect(err421.retryable).toBe(true);
    expect(err421.statusCode).toBe(421);

    // 从 response 字符串解析 450 -> retryable: true
    const err450 = await runWithError(
      Object.assign(new Error("Temp"), { response: "450 4.2.1 Try again later" }),
    );
    expect(err450.retryable).toBe(true);
    expect(err450.statusCode).toBe(450);

    // SMTP 550 -> retryable: false
    const err550 = await runWithError(
      Object.assign(new Error("Mailbox unavailable"), { responseCode: 550 }),
    );
    expect(err550.retryable).toBe(false);
    expect(err550.statusCode).toBe(550);

    // ECONNECTION / ETIMEDOUT -> retryable: true
    const errConn = await runWithError(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }));
    expect(errConn.retryable).toBe(true);

    // EAUTH -> retryable: false
    const errAuth = await runWithError(
      Object.assign(new Error("invalid login"), { code: "EAUTH" }),
    );
    expect(errAuth.retryable).toBe(false);

    // verify 失败也按相同规则分类
    const verifyFailTransport = new SmtpEmailTransport({
      transporter: {
        async sendMail() {
          return {};
        },
        async verify() {
          throw Object.assign(new Error("Auth failed"), { responseCode: 535 });
        },
      },
    });
    let verifyErr: unknown;
    try {
      await verifyFailTransport.verify();
    } catch (err) {
      verifyErr = err;
    }
    expect(verifyErr).toBeInstanceOf(EmailTransportError);
    expect((verifyErr as EmailTransportError).retryable).toBe(false);
    expect((verifyErr as EmailTransportError).statusCode).toBe(535);

    // AbortSignal 中止（前置与发送中）
    const preAbort = new AbortController();
    preAbort.abort();
    const abortSmtp = new SmtpEmailTransport({
      transporter: {
        sendMail: () => new Promise(() => {}),
      },
    });
    await expect(abortSmtp.send(await makeNormalized({ signal: preAbort.signal }))).rejects.toThrow(
      EmailTransportError,
    );

    const midAbort = new AbortController();
    setTimeout(() => midAbort.abort(new Error("cancel smtp")), 15);
    let midErr: unknown;
    try {
      await abortSmtp.send(await makeNormalized({ signal: midAbort.signal }));
    } catch (err) {
      midErr = err;
    }
    expect(midErr).toBeInstanceOf(EmailTransportError);
    expect((midErr as EmailTransportError).retryable).toBe(false);

    // 未安装可选 peer nodemailer 时抛出清晰的 EmailConfigurationError
    const missingPeerTransport = new SmtpEmailTransport({ host: "smtp.example.test" });
    await expect(missingPeerTransport.verify()).rejects.toThrow(EmailConfigurationError);

    // createTransport 返回非法对象
    const badFactoryTransport = new SmtpEmailTransport({
      createTransport: () => ({}) as never,
    });
    await expect(badFactoryTransport.send(msg)).rejects.toThrow(EmailConfigurationError);

    // 配置校验
    expect(() => new SmtpEmailTransport(null as never)).toThrow(EmailConfigurationError);
    expect(() => new SmtpEmailTransport({})).toThrow(EmailConfigurationError);
    expect(() => new SmtpEmailTransport({ host: "h", name: " " })).toThrow(EmailConfigurationError);
    expect(() => new SmtpEmailTransport({ transporter: {} as never })).toThrow(
      EmailConfigurationError,
    );
    expect(() => new SmtpEmailTransport({ createTransport: "no" as never })).toThrow(
      EmailConfigurationError,
    );
    expect(() => new SmtpEmailTransport({ host: "h", port: 70000 })).toThrow(
      EmailConfigurationError,
    );
    expect(() => new SmtpEmailTransport({ host: "h", secure: "yes" as never })).toThrow(
      EmailConfigurationError,
    );
    expect(() => new SmtpEmailTransport({ host: "h", pool: "yes" as never })).toThrow(
      EmailConfigurationError,
    );
    expect(() => new SmtpEmailTransport({ host: "h", auth: { user: "u" } as never })).toThrow(
      EmailConfigurationError,
    );
    expect(() => new SmtpEmailTransport({ host: "h", connectionTimeout: 0 })).toThrow(
      EmailConfigurationError,
    );
  });
});
