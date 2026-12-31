import { expect, test } from "bun:test";
import { createEventRecorder, createTestClock, request, Test } from "@sunxjs/testing";
import { GreetingController, GreetingRepo } from "../src/index.ts";

test("testing supports overrideProvider, zero-port request(), virtual clock, and event recorder", async () => {
  await using app = await Test.createTestingModule({
    providers: [GreetingRepo],
    controllers: [GreetingController],
  })
    .overrideProvider(GreetingRepo)
    .useValue({ template: () => "Hi (mocked)" })
    .compile();

  const res = await request(app).get("/greet").expect(200);
  expect(res.json()).toEqual({ message: "Hi (mocked), Sunx!" });

  const clock = createTestClock(1_000);
  let fired = false;
  clock.setTimeout(() => {
    fired = true;
  }, 500);
  clock.advance(499);
  expect(fired).toBe(false);
  clock.advance(1);
  expect(fired).toBe(true);

  const rec = createEventRecorder(app.events);
  rec.bus.emit("demo.evt", { ok: true });
  expect(rec.count("demo.evt")).toBe(1);
});
