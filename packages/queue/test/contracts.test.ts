import { test } from "bun:test";
import { MemoryQueueDriver } from "../index.ts";
import { BullMQQueueDriver } from "../src/drivers/bullmq/index.ts";
import { RabbitMQQueueDriver } from "../src/drivers/rabbitmq/index.ts";
import { RedisQueueDriver } from "../src/drivers/redis/index.ts";
import { verifyQueueDriverContract } from "../src/testing/contracts.ts";
import {
  createFakeAmqpBroker,
  createFakeBullMQModule,
  FakeQueueClock,
  FakeRedisQueueClient,
} from "./helpers.ts";

test("MemoryQueueDriver passes verifyQueueDriverContract", async () => {
  const clock = new FakeQueueClock();
  const driver = new MemoryQueueDriver({ clock });
  await verifyQueueDriverContract(driver, {
    advanceClock: (ms) => clock.advance(ms),
    close: true,
  });
});

test("RedisQueueDriver (fake RedisQueueClient) passes verifyQueueDriverContract", async () => {
  const clock = new FakeQueueClock();
  const client = new FakeRedisQueueClient(clock);
  const driver = new RedisQueueDriver({
    client,
    clock,
    pollIntervalMs: 10,
    claimIntervalMs: 500,
  });
  await verifyQueueDriverContract(driver, {
    advanceClock: (ms) => clock.advance(ms),
    close: true,
  });
});

test("BullMQQueueDriver (fake BullMQ module) passes verifyQueueDriverContract", async () => {
  const clock = new FakeQueueClock();
  const fake = createFakeBullMQModule(clock);
  const driver = new BullMQQueueDriver({ bullmq: fake.module });
  await verifyQueueDriverContract(driver, {
    advanceClock: (ms) => clock.advance(ms),
    close: true,
  });
});

test("RabbitMQQueueDriver (default delayStrategy: none) passes verifyQueueDriverContract", async () => {
  const clock = new FakeQueueClock();
  const broker = createFakeAmqpBroker(clock);
  const driver = new RabbitMQQueueDriver({
    connection: broker.connection,
    delayStrategy: "none",
    maxPriority: 0,
    clock,
  });
  await verifyQueueDriverContract(driver, {
    advanceClock: (ms) => clock.advance(ms),
    close: true,
  });
});

test("RabbitMQQueueDriver (x-delayed-message + maxPriority) passes verifyQueueDriverContract", async () => {
  const clock = new FakeQueueClock();
  const broker = createFakeAmqpBroker(clock);
  const driver = new RabbitMQQueueDriver({
    connection: broker.connection,
    delayStrategy: "x-delayed-message",
    maxPriority: 10,
    clock,
  });
  await verifyQueueDriverContract(driver, {
    advanceClock: (ms) => clock.advance(ms),
    close: true,
  });
});
