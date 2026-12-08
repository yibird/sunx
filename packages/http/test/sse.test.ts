import { expect, test } from "bun:test";
import { SseStream, type SseEvent } from "../index.ts";

test("frames events and comments, tracks the last event id and closes idempotently", async () => {
  const stream = new SseStream({ heartbeatMs: 0 });
  expect(stream.closed).toBe(false);
  expect(stream.lastEventId).toBeUndefined();
  expect(stream.signal.aborted).toBe(false);
  stream.comment("ready");
  stream.send({ id: "7", event: "tick", retry: 1_500, data: "a\nb" });
  stream.send({ data: { x: 1 } });
  expect(stream.lastEventId).toBe("7");

  const response = stream.toResponse();
  expect(response.headers.get("content-type")).toBe("text/event-stream");
  expect(response.headers.get("cache-control")).toContain("no-cache");
  stream.close();
  expect(stream.closed).toBe(true);
  expect(stream.signal.aborted).toBe(true);
  stream.close();
  stream.send({ data: "after" });
  stream.comment("after");

  const text = await response.text();
  expect(text).toContain(": ready");
  expect(text).toContain("id: 7");
  expect(text).toContain("event: tick");
  expect(text).toContain("retry: 1500");
  expect(text).toContain("data: a");
  expect(text).toContain("data: b");
  expect(text).toContain('data: {"x":1}');
  expect(text).not.toContain("after");
});

test("custom response headers override the SSE defaults", async () => {
  const stream = new SseStream({ heartbeatMs: 0 });
  stream.comment("x");
  stream.close();
  const response = stream.toResponse({ "x-sse": "1", "content-type": "text/custom" });
  expect(response.headers.get("content-type")).toBe("text/custom");
  expect(response.headers.get("x-sse")).toBe("1");
  expect(await response.text()).toContain(": x");
});

test("close callbacks honor unsubscription and run for late listeners", async () => {
  const stream = new SseStream({ heartbeatMs: 0 });
  let calls = 0;
  const unsubscribe = stream.onClose(() => {
    calls++;
  });
  stream.onClose(() => {
    calls += 10;
  })();
  unsubscribe();
  stream.close();
  expect(calls).toBe(0);
  expect(stream.closed).toBe(true);

  let late = 0;
  stream.onClose(() => {
    late++;
  });
  expect(late).toBe(0);
  await Promise.resolve();
  expect(late).toBe(1);
  stream.close();
  expect(late).toBe(1);
});

test("SseStream.from forwards async iterable events and closes the stream", async () => {
  async function* events(): AsyncIterable<SseEvent> {
    yield { id: "1", data: "one" };
    yield { event: "two", retry: 5, data: { two: 2 } };
  }
  const stream = SseStream.from(events(), { heartbeatMs: 0 });
  const text = await stream.toResponse().text();
  expect(text).toContain("id: 1");
  expect(text).toContain("data: one");
  expect(text).toContain("event: two");
  expect(text).toContain("retry: 5");
  expect(text).toContain('data: {"two":2}');
  expect(stream.closed).toBe(true);
  expect(stream.signal.aborted).toBe(true);
});

test("SseStream.from closes the stream when the iterable fails", async () => {
  async function* events(): AsyncIterable<SseEvent> {
    yield { data: "before" };
    throw new Error("source failed");
  }
  const stream = SseStream.from(events(), { heartbeatMs: 0 });
  const text = await stream.toResponse().text();
  expect(text).toContain("data: before");
  expect(stream.closed).toBe(true);
});

test("heartbeat comments are emitted until the stream closes", async () => {
  const stream = new SseStream({ heartbeatMs: 5 });
  const reader = stream.toResponse().body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + 1_000;
  while ((text.match(/: \n\n/g)?.length ?? 0) < 2 && Date.now() < deadline) {
    const result = await Promise.race([
      reader.read(),
      Bun.sleep(100).then(() => ({ value: undefined, done: false as const })),
    ]);
    if (!result.done && result.value) text += decoder.decode(result.value, { stream: true });
  }
  expect(text.match(/: \n\n/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
  stream.close();
  await reader.cancel().catch(() => undefined);
});
