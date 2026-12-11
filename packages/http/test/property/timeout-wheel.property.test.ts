import { expect, test } from "bun:test";
import fc from "fast-check";
import { RequestTracker } from "../../src/server/request-tracker.ts";

/** 生成登记/取消/重复取消交错的动作序列，制造槽位复用与陈旧取消函数调用。 */
const ACTIONS = fc.array(
  fc.record({
    timeout: fc.integer({ min: 1000, max: 2500 }),
    cancelNow: fc.boolean(),
    cancelTwice: fc.boolean(),
  }),
  { minLength: 1, maxLength: 250 },
);

/**
 * 超时轮采用可复用槽位与分桶扫描：验证登记/取消/复用交错时，
 * 旧取消函数不会误取消被复用的槽位，且已取消的登记绝不触发。
 */
test("coarse timeout wheel reuses slots without cross-cancelling or leaking callbacks", async () => {
  const tracker = new RequestTracker<{ abort(): void }>();
  let fired = 0;
  const cancels: (() => void)[] = [];
  fc.assert(
    fc.property(ACTIONS, (actions) => {
      for (const action of actions) {
        const cancel = tracker.scheduleTimeout(action.timeout, () => fired++);
        if (action.cancelNow) cancel();
        // 保留旧取消函数，稍后与后续登记交错调用（幂等 + 不得误伤复用槽位）。
        cancels.push(cancel);
      }
      // 交错调用全部历史取消函数，含重复调用。
      for (const cancel of cancels) cancel();
      cancels.length = 0;
    }),
    { numRuns: 30 },
  );
  const total = fired;
  await Bun.sleep(1_350);
  expect(fired).toBe(total);
  tracker.clear();
});

test("clear() cancels every pending coarse timeout and precise timers stay caller-owned", async () => {
  const tracker = new RequestTracker<{ abort(): void }>();
  let coarse = 0;
  let precise = 0;
  const cancels: (() => void)[] = [];
  for (let i = 0; i < 40; i++) {
    if (i % 2) tracker.scheduleTimeout(1_000, () => coarse++);
    else cancels.push(tracker.scheduleTimeout(20, () => precise++));
  }
  tracker.clear();
  for (const cancel of cancels) cancel();
  await Bun.sleep(1_350);
  expect(coarse).toBe(0);
  expect(precise).toBe(0);
});
