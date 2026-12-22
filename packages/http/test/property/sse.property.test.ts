import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { HttpDefinitionError } from "../../src/errors/index.ts";
import { SseStream } from "../../src/sse/index.ts";

const NUM_RUNS = 30;

async function readFrames(stream: SseStream, stopAfter: (text: string) => boolean) {
  const response = stream.toResponse();
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (!stopAfter(text)) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value);
  }
  await reader.cancel().catch(() => undefined);
  return text;
}

function assertFrameLines(text: string): void {
  for (const line of text.split("\n")) {
    if (line === "") continue;
    expect(line).toMatch(/^(id|event|retry|data|:)/);
    expect(line).not.toContain("\r");
  }
}

test("valid events encode to well-formed frames without header injection", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.stringMatching(/^[A-Za-z0-9_-]{0,16}$/),
      fc.stringMatching(/^[A-Za-z0-9_-]{0,16}$/),
      fc.nat({ max: 60_000 }),
      fc.stringMatching(/^[A-Za-z0-9 \r\n]{0,80}$/),
      async (id, event, retry, data) => {
        const stream = new SseStream({ heartbeatMs: 0 });
        stream.send({ id, event, retry, data });
        const text = await readFrames(stream, (value) => value.includes("data:"));
        assertFrameLines(text);
        if (id !== "") expect(text).toContain(`id: ${id}\n`);
        if (event !== "") expect(text).toContain(`event: ${event}\n`);
        expect(text).toContain(`retry: ${retry}\n`);
        expect(stream.lastEventId).toBe(id === "" ? "" : id);
        stream.close();
      },
    ),
    { numRuns: NUM_RUNS },
  );
});

test("invalid ids, events, and retry values throw without updating lastEventId", () => {
  fc.assert(
    fc.property(
      fc.constantFrom("\r", "\n", "\0"),
      fc.stringMatching(/^[A-Za-z0-9]{0,10}$/),
      (idControl, tail) => {
        const stream = new SseStream({ heartbeatMs: 0 });
        stream.send({ id: "safe", data: "ok" });
        expect(() => stream.send({ id: `bad${idControl}${tail}`, data: "x" })).toThrow(
          HttpDefinitionError,
        );
        for (const eventControl of ["\r", "\n"]) {
          expect(() => stream.send({ event: `bad${eventControl}`, data: "x" })).toThrow(
            HttpDefinitionError,
          );
        }
        expect(stream.lastEventId).toBe("safe");
        stream.close();
      },
    ),
    { numRuns: NUM_RUNS },
  );
  for (const retry of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const stream = new SseStream({ heartbeatMs: 0 });
    expect(() => stream.send({ retry, data: "x" })).toThrow(HttpDefinitionError);
    stream.close();
  }
});

test("close is idempotent and suppresses later sends", () => {
  const stream = new SseStream({ heartbeatMs: 0 });
  let closes = 0;
  stream.onClose(() => closes++);
  stream.send({ id: "1", data: "one" });
  stream.close();
  stream.close();
  stream.send({ id: "2", data: "two" });
  expect(closes).toBe(1);
  expect(stream.closed).toBe(true);
  expect(stream.lastEventId).toBe("1");
});
