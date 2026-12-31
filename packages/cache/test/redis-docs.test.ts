import { RedisClient } from "bun";
import { expect, test } from "bun:test";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import {
  CacheConfigurationError,
  createCache,
  type CacheNotifier,
  type CacheStore,
} from "../index.ts";
import { verifyCacheNotifierContract, verifyCacheStoreContract } from "../src/testing/contracts.ts";

const redisUrl = process.env.SUNX_CACHE_TEST_REDIS_URL;
type RedisStore = new (options: { client: RedisClient }) => CacheStore & { close(): Promise<void> };
type RedisNotifier = new (options: {
  pub: RedisClient;
  sub: RedisClient;
  channel: string;
}) => CacheNotifier & {
  emitReconnect(): void;
  onReconnect(handler: () => void | Promise<void>): () => void;
  close(): Promise<void>;
};

async function readSnippet(locale: "en" | "zh", name: string): Promise<string> {
  const url = new URL(
    "../../../docs/docs/" + locale + "/data/cache/custom-extensions.md",
    import.meta.url,
  );
  const markdown = (await Bun.file(url).text()).replace(/\r\n/g, "\n");
  const fence = String.fromCharCode(96).repeat(3);
  const classStart = markdown.indexOf("export class " + name);
  const start = markdown.lastIndexOf(fence + "ts\n", classStart);
  const end = markdown.indexOf("\n" + fence, classStart);
  if (classStart < 0 || start < 0 || end < 0) throw new Error("Missing Redis example " + name);
  const block = markdown.slice(start + 6, end);
  const assembly = block.match(/\n\/\/ (?:完整多级装配示例|Complete multi-tier assembly)/);
  return block.slice(0, assembly?.index);
}

async function loadExample<T>(name: string): Promise<T> {
  const moduleUrl = new URL("../index.ts", import.meta.url).href;
  const source = (await readSnippet("en", name))
    .replace('import { RedisCacheStore } from "./redis-cache-store";\n', "")
    .replace('from "@sunxjs/cache"', "from " + JSON.stringify(moduleUrl));
  const code = new Bun.Transpiler({ loader: "ts" }).transformSync(source);
  const loaded = await import(
    "data:text/javascript;base64," + Buffer.from(code).toString("base64")
  );
  return loaded[name];
}

async function waitUntil(check: () => boolean | Promise<boolean>): Promise<void> {
  const end = Date.now() + 2_000;
  while (!(await check())) {
    if (Date.now() >= end) throw new Error("Timed out waiting for Redis");
    await Bun.sleep(10);
  }
}

test("both translations carry the same Redis adapter logic", async () => {
  for (const name of ["RedisCacheStore", "RedisPubSubCacheNotifier"]) {
    expect(await readSnippet("en", name)).toBe(await readSnippet("zh", name));
  }
});

test.skipIf(!redisUrl)(
  "documented Redis store isolates namespaces and snapshots values with TTL",
  async () => {
    const Store = await loadExample<RedisStore>("RedisCacheStore");
    const client = new RedisClient(redisUrl, { enableOfflineQueue: false });
    await client.connect();
    const store = new Store({ client });
    const prefix = "sunx-" + crypto.randomUUID();
    const namespace = prefix + "[ra]";
    const other = prefix + "r";
    const key = namespace + ":entry";
    const neighbor = other + ":entry";
    const unicode = namespace + ":猫";
    const escaped = namespace + ":a\\b";
    const cache = await createCache({ namespace, local: { enabled: false }, remote: { store } });
    try {
      await verifyCacheStoreContract(store, { ttl: 100 });
      await cache.set("entry", "owner", { ttl: 30_000 });
      await store.set(neighbor, "neighbor");
      await store.set(unicode, "unicode");
      await store.set(escaped, "literal");
      await expect(
        cache.set("too-large", "value", { ttl: Number.MAX_VALUE }),
      ).rejects.toBeInstanceOf(CacheConfigurationError);
      const entries = await store.mgetWithTtl!([key, neighbor, prefix + ":missing"]);
      expect(entries[0]?.value).toBe('"owner"');
      expect(entries[0]?.ttl).toBeGreaterThan(0);
      expect(entries[1]).toEqual({ value: "neighbor", ttl: -1 });
      expect(entries[2]).toBeUndefined();
      expect(await cache.getKeysByPattern("a\\b")).toEqual(["a\\b"]);
      expect(await cache.delByPattern("?")).toBe(1);
      await cache.clear();
      expect(await store.get(key)).toBeUndefined();
      expect(await store.get(escaped)).toBeUndefined();
      expect(await store.get(neighbor)).toBe("neighbor");
      await store.close();
      await expect(store.get(neighbor)).rejects.toThrow("closed");
      expect(await client.get(neighbor)).toBe("neighbor");
    } finally {
      await cache.close();
      await client.unlink(key, neighbor, unicode, escaped);
      await store.close();
      client.close();
    }
  },
);

test.skipIf(!redisUrl)(
  "documented Redis notifier rolls back failed and concurrent subscriptions",
  async () => {
    const Notifier = await loadExample<RedisNotifier>("RedisPubSubCacheNotifier");
    const pub = new RedisClient(redisUrl, { enableOfflineQueue: false });
    const sub = new RedisClient(redisUrl, { enableOfflineQueue: false });
    const channel = "sunx-test:" + crypto.randomUUID();
    const notifier = new Notifier({ pub, sub, channel });
    let failed = 0;
    let first = 0;
    let second = 0;
    const subscriberCount = async () => Number((await pub.send("PUBSUB", ["NUMSUB", channel]))[1]);
    try {
      await pub.connect();
      await expect(
        notifier.subscribe(() => {
          failed++;
        }),
      ).rejects.toThrow();
      await sub.connect();
      const [off1, off2] = await Promise.all([
        notifier.subscribe(() => {
          first++;
        }),
        notifier.subscribe(() => {
          second++;
        }),
      ]);
      await notifier.publish({
        version: 1,
        id: "test",
        namespace: "",
        origin: "peer",
        createdAt: Date.now(),
        clear: true,
      });
      await waitUntil(() => first > 0 && second > 0);
      await Promise.all([off1(), off2()]);
      expect([failed, first, second, await subscriberCount()]).toEqual([0, 1, 1, 0]);
      await verifyCacheNotifierContract(notifier, { reconnect: () => notifier.emitReconnect() });
    } finally {
      await notifier.close();
      pub.close();
      sub.close();
    }
  },
);

test.skipIf(!redisUrl)(
  "documented Redis notifier clears L1 after the first real resubscription",
  async () => {
    const Store = await loadExample<RedisStore>("RedisCacheStore");
    const Notifier = await loadExample<RedisNotifier>("RedisPubSubCacheNotifier");
    const target = new URL(redisUrl!);
    const sockets = new Set<Socket>();
    let online = true;
    const proxy = createServer((socket) => {
      if (!online) {
        socket.destroy();
        return;
      }
      sockets.add(socket);
      const upstream = connect(Number(target.port || 6379), target.hostname);
      upstream.on("error", () => socket.destroy());
      socket.on("error", () => upstream.destroy());
      socket.on("close", () => {
        sockets.delete(socket);
        upstream.destroy();
      });
      upstream.on("close", () => socket.destroy());
      socket.pipe(upstream).pipe(socket);
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const proxyUrl = new URL(target);
    proxyUrl.hostname = "127.0.0.1";
    proxyUrl.port = String((proxy.address() as AddressInfo).port);
    const pub = new RedisClient(redisUrl);
    const sub = new RedisClient(proxyUrl.href, { autoReconnect: true, maxRetries: 100 });
    let connections = 0;
    const previous = () => {
      connections++;
    };
    sub.onconnect = previous;
    const namespace = "sunx-test-" + crypto.randomUUID();
    const channel = namespace + ":events";
    const subscriberCount = async () => Number((await pub.send("PUBSUB", ["NUMSUB", channel]))[1]);
    try {
      await pub.connect();
      await sub.connect();
      const notifier = new Notifier({ pub, sub, channel });
      let subscribersOnReconnect: number | undefined;
      notifier.onReconnect(async () => {
        subscribersOnReconnect = await subscriberCount();
      });
      const cache = await createCache({
        namespace,
        local: { defaultTtl: 0 },
        remote: { store: new Store({ client: pub }) },
        consistency: { notifier, ownsNotifier: true },
      });
      try {
        await cache.set("k", "old");
        expect(await cache.get("k")).toBe("old");
        online = false;
        for (const socket of sockets) socket.destroy();
        await waitUntil(async () => (await subscriberCount()) === 0);
        await pub.set(namespace + ":k", '"new"');
        online = true;
        await waitUntil(() => subscribersOnReconnect !== undefined);
        expect(subscribersOnReconnect).toBe(1);
        expect(connections).toBeGreaterThanOrEqual(2);
        expect(await cache.get("k")).toBe("new");
      } finally {
        await cache.close();
      }
      expect(sub.onconnect).toBe(previous);
    } finally {
      await pub.unlink(namespace + ":k");
      sub.close();
      pub.close();
      for (const socket of sockets) socket.destroy();
      proxy.close();
    }
  },
);
