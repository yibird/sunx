// @sunxjs/transform-ignore

/** Message envelope broadcast across `HttpServer` instances or worker processes. */
export interface WebSocketPubSubMessage {
  readonly origin: string;
  readonly topic: string;
  readonly payload: string | Uint8Array;
  readonly compress?: boolean;
}

/** Pluggable cross-process Pub/Sub transport for WebSocket topic broadcasting. */
export interface WebSocketPubSubAdapter {
  publish(message: WebSocketPubSubMessage): void | Promise<void>;
  subscribe(
    handler: (message: WebSocketPubSubMessage) => void,
  ): (() => void | Promise<void>) | Promise<() => void | Promise<void>>;
  close?(): void | Promise<void>;
}

/** Options for configuring WebSocket behavior on `HttpModule`. */
export interface HttpWebSocketOptions {
  readonly pubsub?: WebSocketPubSubAdapter;
}

/**
 * In-memory WebSocket Pub/Sub bus shared across multiple `HttpServer` instances in the same process.
 * Useful for integration testing multi-node fan-out without external infrastructure.
 */
export class MemoryWebSocketPubSub implements WebSocketPubSubAdapter {
  readonly #handlers = new Set<(message: WebSocketPubSubMessage) => void>();

  publish(message: WebSocketPubSubMessage): void {
    const clonedPayload =
      message.payload instanceof Uint8Array ? new Uint8Array(message.payload) : message.payload;
    const envelope: WebSocketPubSubMessage = {
      origin: message.origin,
      topic: message.topic,
      payload: clonedPayload,
      ...(message.compress === undefined ? {} : { compress: message.compress }),
    };
    for (const handler of this.#handlers) {
      handler(envelope);
    }
  }

  subscribe(handler: (message: WebSocketPubSubMessage) => void): () => void {
    this.#handlers.add(handler);
    return () => {
      this.#handlers.delete(handler);
    };
  }

  close(): void {
    this.#handlers.clear();
  }
}

/**
 * Same-host WebSocket Pub/Sub adapter backed by `BroadcastChannel`.
 * Works across Bun worker threads / contexts without external brokers.
 */
export class BroadcastChannelWebSocketPubSub implements WebSocketPubSubAdapter {
  readonly #channelName: string;
  readonly #channel: BroadcastChannel;
  readonly #handlers = new Set<(message: WebSocketPubSubMessage) => void>();

  constructor(channelName = "sunx:ws:pubsub") {
    if (typeof BroadcastChannel === "undefined") {
      throw new Error("BroadcastChannel is not available in this runtime.");
    }
    this.#channelName = channelName;
    this.#channel = new BroadcastChannel(this.#channelName);
    this.#channel.addEventListener("message", (event: Event) => {
      const msg = (event as MessageEvent).data as WebSocketPubSubMessage;
      if (!msg || typeof msg.origin !== "string" || typeof msg.topic !== "string") return;
      for (const handler of this.#handlers) {
        handler(msg);
      }
    });
  }

  publish(message: WebSocketPubSubMessage): void {
    this.#channel.postMessage(message);
  }

  subscribe(handler: (message: WebSocketPubSubMessage) => void): () => void {
    this.#handlers.add(handler);
    return () => {
      this.#handlers.delete(handler);
    };
  }

  close(): void {
    this.#handlers.clear();
    this.#channel.close();
  }
}

/** Duck-typed Redis Pub/Sub client pair compatible with Bun native `RedisClient` and `ioredis`. */
export interface RedisPubSubClient {
  publish(channel: string, message: string): Promise<unknown>;
}

export interface RedisSubscriberClient {
  subscribe(
    channel: string,
    listener: (message: string, channel: string) => void,
  ): Promise<unknown>;
  unsubscribe(channel: string): Promise<unknown>;
}

export interface RedisWebSocketPubSubOptions {
  readonly channel?: string;
}

interface SerializedEnvelope {
  readonly origin: string;
  readonly topic: string;
  readonly kind: "text" | "binary";
  readonly data: string;
  readonly compress?: boolean;
}

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

function base64ToBytes(encoded: string): Uint8Array {
  const buf = Buffer.from(encoded, "base64");
  return new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
}

/**
 * Cross-process WebSocket Pub/Sub adapter backed by Redis PUBLISH/SUBSCRIBE.
 * Safely encodes both text and binary payloads as JSON envelopes.
 */
export class RedisWebSocketPubSub implements WebSocketPubSubAdapter {
  readonly #publisher: RedisPubSubClient;
  readonly #subscriber: RedisSubscriberClient;
  readonly #channel: string;
  readonly #handlers = new Set<(message: WebSocketPubSubMessage) => void>();
  #subscribed = false;

  constructor(
    publisher: RedisPubSubClient,
    subscriber: RedisSubscriberClient,
    options: RedisWebSocketPubSubOptions = {},
  ) {
    this.#publisher = publisher;
    this.#subscriber = subscriber;
    this.#channel = options.channel ?? "sunx:ws:pubsub";
  }

  async publish(message: WebSocketPubSubMessage): Promise<void> {
    const isBinary = message.payload instanceof Uint8Array;
    const envelope: SerializedEnvelope = {
      origin: message.origin,
      topic: message.topic,
      kind: isBinary ? "binary" : "text",
      data: isBinary ? bytesToBase64(message.payload as Uint8Array) : (message.payload as string),
      ...(message.compress === undefined ? {} : { compress: message.compress }),
    };
    await this.#publisher.publish(this.#channel, JSON.stringify(envelope));
  }

  async subscribe(
    handler: (message: WebSocketPubSubMessage) => void,
  ): Promise<() => Promise<void>> {
    this.#handlers.add(handler);
    if (!this.#subscribed) {
      this.#subscribed = true;
      await this.#subscriber.subscribe(this.#channel, (raw) => {
        let parsed: SerializedEnvelope;
        try {
          parsed = JSON.parse(raw) as SerializedEnvelope;
        } catch {
          return;
        }
        if (
          !parsed ||
          typeof parsed.origin !== "string" ||
          typeof parsed.topic !== "string" ||
          typeof parsed.data !== "string"
        ) {
          return;
        }
        const message: WebSocketPubSubMessage = {
          origin: parsed.origin,
          topic: parsed.topic,
          payload: parsed.kind === "binary" ? base64ToBytes(parsed.data) : parsed.data,
          ...(parsed.compress === undefined ? {} : { compress: parsed.compress }),
        };
        for (const fn of this.#handlers) {
          fn(message);
        }
      });
    }
    return async () => {
      this.#handlers.delete(handler);
      if (this.#handlers.size === 0 && this.#subscribed) {
        this.#subscribed = false;
        await this.#subscriber.unsubscribe(this.#channel);
      }
    };
  }

  async close(): Promise<void> {
    this.#handlers.clear();
    if (this.#subscribed) {
      this.#subscribed = false;
      await this.#subscriber.unsubscribe(this.#channel);
    }
  }
}
