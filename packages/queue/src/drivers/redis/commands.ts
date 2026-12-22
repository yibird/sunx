import { QueueDriverError } from "../../errors.ts";
import type { RedisKeySpace } from "./protocol.ts";
import type { CompiledLuaScript, RedisQueueClient } from "./types.ts";

export class RedisCommands {
  readonly #initializedGroups = new Set<string>();

  constructor(
    private readonly client: RedisQueueClient,
    private readonly keys: RedisKeySpace,
    private readonly consumerGroup: string,
  ) {}

  async send(command: string, args: string[], operation: string, queue?: string): Promise<unknown> {
    try {
      return await this.client.send(command, args);
    } catch (cause) {
      throw new QueueDriverError(`Redis command "${command}" failed during "${operation}".`, {
        driver: "redis",
        operation,
        queue,
        cause,
      });
    }
  }

  /** 优先通过 `EVALSHA` 执行预编译 Lua 脚本，命中 `NOSCRIPT` 时自动回退 `EVAL` 并缓存脚本。 */
  async evalScript(
    script: CompiledLuaScript,
    keys: readonly string[],
    args: readonly string[],
    operation: string,
    queue?: string,
  ): Promise<unknown> {
    const tail = [String(keys.length), ...keys, ...args];
    try {
      return await this.client.send("EVALSHA", [script.sha1, ...tail]);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      if (message.includes("NOSCRIPT")) {
        return await this.send("EVAL", [script.source, ...tail], operation, queue);
      }
      throw new QueueDriverError(`Redis command "EVALSHA" failed during "${operation}".`, {
        driver: "redis",
        operation,
        queue,
        cause,
      });
    }
  }

  async ensureGroup(queue: string): Promise<void> {
    if (this.#initializedGroups.has(queue)) return;
    try {
      await this.client.send("XGROUP", [
        "CREATE",
        this.keys.stream(queue),
        this.consumerGroup,
        "0",
        "MKSTREAM",
      ]);
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      if (!msg.includes("BUSYGROUP")) {
        throw new QueueDriverError(`Failed to initialize Redis consumer group for "${queue}".`, {
          driver: "redis",
          operation: "consume",
          queue,
          cause,
        });
      }
    }
    this.#initializedGroups.add(queue);
  }
}
