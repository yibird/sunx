import type { EmailAddressInput, EmailTransport } from "../contracts.ts";
import { EMAIL_ERROR_CODES, EmailCapabilityError } from "../errors.ts";
import { normalizeAddress, normalizeMessage } from "../normalize.ts";

/**
 * 内置或第三方 `EmailTransport` 的契约测试选项。
 * 不依赖特定测试框架：在任意测试中 `await` 即可，失败时抛出携带用例名的 `Error`。
 */
export interface EmailTransportContractOptions {
  /** 测试使用的发件人地址，默认 `{ name: "Sunx Contract", address: "sender@example.com" }`。 */
  readonly from?: EmailAddressInput;
  /** 测试使用的主收件人地址，默认 `"recipient@example.com"`。 */
  readonly to?: EmailAddressInput;
  /** 是否校验可选 `sendBatch()`；默认在传输器实现 `sendBatch` 时自动校验。 */
  readonly sendBatch?: boolean;
  /** 是否校验可选 `verify()`；`true` 强制成功，`false` 跳过，省略时自动探测（抛出 `EmailCapabilityError` 视为合规）。 */
  readonly verify?: boolean;
  /** 是否调用并校验可选 `close()`（含幂等二次调用）；默认 `false`。 */
  readonly close?: boolean;
}

const KIND = "EmailTransport";

function contractError(caseName: string, message: string): never {
  throw new Error(`${KIND} contract failed [${caseName}]: ${message}`);
}

function assertEqual<T>(caseName: string, actual: T, expected: T): void {
  if (!Object.is(actual, expected)) {
    contractError(caseName, `expected ${String(expected)}, received ${String(actual)}`);
  }
}

function assertTrue(caseName: string, value: boolean, message: string): void {
  if (!value) {
    contractError(caseName, message);
  }
}

function assertIncludesAll(
  caseName: string,
  accepted: readonly string[],
  expectedAddresses: readonly string[],
): void {
  const lowered = new Set(accepted.map((item) => item.toLowerCase()));
  for (const addr of expectedAddresses) {
    assertTrue(
      caseName,
      lowered.has(addr.toLowerCase()),
      `expected accepted list (${JSON.stringify(accepted)}) to include "${addr}"`,
    );
  }
}

/**
 * 验证 `EmailTransport` 的核心发送契约：
 * - 单封发送（`text` + `html` + 自定义头 + 标签 + 幂等键）；
 * - 多收件人（`to` 数组、`cc`、`bcc`、`replyTo`）；
 * - 普通文本附件与内联 `cid` 二进制附件；
 * - 可选 `sendBatch()`（含空数组与多封批量发送）；
 * - 可选 `verify()` 与幂等 `close()`。
 */
export async function verifyEmailTransportContract(
  transport: EmailTransport,
  options: EmailTransportContractOptions = {},
): Promise<void> {
  assertTrue(
    "transport shape",
    typeof transport === "object" && transport !== null && typeof transport.send === "function",
    "transport must be an object implementing send()",
  );
  assertTrue(
    "transport name",
    typeof transport.name === "string" && transport.name.trim().length > 0,
    "transport must expose a non-empty string name",
  );

  const from = normalizeAddress(
    options.from ?? { name: "Sunx Contract", address: "sender@example.com" },
    "from",
  );
  const primaryTo = normalizeAddress(options.to ?? "recipient@example.com", "to");
  const sendBatchEnabled = options.sendBatch ?? typeof transport.sendBatch === "function";

  // 1. 单封发送（text + html + headers + tags + idempotencyKey）
  const singleMessage = await normalizeMessage({
    from,
    to: primaryTo,
    subject: "Contract single email",
    text: "Plain text body",
    html: "<p>HTML body</p>",
    headers: { "X-Contract-Suite": "sunx-email" },
    tags: [{ name: "suite", value: "contract" }],
    idempotencyKey: `contract-single-${crypto.randomUUID()}`,
  });
  const singleResult = await transport.send(singleMessage);
  assertTrue(
    "single send id",
    typeof singleResult.id === "string" && singleResult.id.trim().length > 0,
    "expected non-empty send result id",
  );
  assertEqual("single send transport", singleResult.transport, transport.name);
  assertIncludesAll("single send accepted", singleResult.accepted, [primaryTo.address]);

  // 2. 多收件人、cc、bcc 与 replyTo
  const multiMessage = await normalizeMessage({
    from,
    to: [primaryTo, { name: "Second User", address: "second@example.com" }],
    cc: ["cc-one@example.com"],
    bcc: ["bcc-one@example.com"],
    replyTo: [{ name: "Support", address: "support@example.com" }],
    subject: "Contract multi-recipient email",
    text: "Hello everyone",
  });
  const multiResult = await transport.send(multiMessage);
  assertTrue(
    "multi send id",
    typeof multiResult.id === "string" && multiResult.id.trim().length > 0,
    "expected non-empty multi-recipient result id",
  );
  assertEqual("multi send transport", multiResult.transport, transport.name);
  assertIncludesAll("multi send accepted", multiResult.accepted, [
    primaryTo.address,
    "second@example.com",
    "cc-one@example.com",
    "bcc-one@example.com",
  ]);

  // 3. 附件（UTF-8 文本附件 + 内联 cid 二进制附件）
  const attachmentMessage = await normalizeMessage({
    from,
    to: primaryTo,
    subject: "Contract attachment email",
    html: '<p>See logo <img src="cid:logo@sunx" /></p>',
    attachments: [
      {
        filename: "summary.txt",
        content: "contract attachment text",
      },
      {
        filename: "pixel.png",
        content: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
        contentType: "image/png",
        cid: "logo@sunx",
      },
    ],
  });
  const attachmentResult = await transport.send(attachmentMessage);
  assertTrue(
    "attachment send id",
    typeof attachmentResult.id === "string" && attachmentResult.id.trim().length > 0,
    "expected non-empty attachment result id",
  );
  assertEqual("attachment send transport", attachmentResult.transport, transport.name);
  assertIncludesAll("attachment send accepted", attachmentResult.accepted, [primaryTo.address]);

  // 4. 可选原生 sendBatch()
  if (sendBatchEnabled) {
    if (typeof transport.sendBatch !== "function") {
      contractError(
        "sendBatch availability",
        "sendBatch option is enabled but transport does not implement sendBatch()",
      );
    }

    const emptyResults = await transport.sendBatch([]);
    assertEqual("sendBatch empty length", emptyResults.length, 0);

    const batchFirst = await normalizeMessage({
      from,
      to: primaryTo,
      subject: "Contract batch #1",
      text: "Batch item 1",
    });
    const batchSecond = await normalizeMessage({
      from,
      to: "batch-second@example.com",
      subject: "Contract batch #2",
      text: "Batch item 2",
    });
    const batchResults = await transport.sendBatch([batchFirst, batchSecond]);
    assertEqual("sendBatch length", batchResults.length, 2);
    assertTrue(
      "sendBatch[0] id",
      typeof batchResults[0]?.id === "string" && batchResults[0].id.trim().length > 0,
      "expected non-empty id for batch item 0",
    );
    assertEqual("sendBatch[0] transport", batchResults[0]?.transport, transport.name);
    assertIncludesAll("sendBatch[0] accepted", batchResults[0]!.accepted, [primaryTo.address]);
    assertTrue(
      "sendBatch[1] id",
      typeof batchResults[1]?.id === "string" && batchResults[1].id.trim().length > 0,
      "expected non-empty id for batch item 1",
    );
    assertEqual("sendBatch[1] transport", batchResults[1]?.transport, transport.name);
    assertIncludesAll("sendBatch[1] accepted", batchResults[1]!.accepted, [
      "batch-second@example.com",
    ]);
  }

  // 5. 可选 verify()
  if (options.verify === true) {
    if (typeof transport.verify !== "function") {
      contractError(
        "verify availability",
        "verify option is enabled but transport does not implement verify()",
      );
    }
    await transport.verify();
  } else if (options.verify === undefined && typeof transport.verify === "function") {
    try {
      await transport.verify();
    } catch (error) {
      const isCapability =
        error instanceof EmailCapabilityError ||
        (typeof error === "object" &&
          error !== null &&
          (error as { code?: unknown }).code === EMAIL_ERROR_CODES.Capability);
      if (!isCapability) {
        throw error;
      }
    }
  }

  // 6. 可选 close()（含幂等性校验）
  if (options.close === true) {
    if (typeof transport.close !== "function") {
      contractError(
        "close availability",
        "close option is enabled but transport does not implement close()",
      );
    }
    await transport.close();
    await transport.close();
  }
}
