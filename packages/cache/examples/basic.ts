import { createApp, createLogger, defineModule, Injectable } from "@sunxjs/core";
import { Cache, CacheModule } from "@sunxjs/cache";

interface User {
  readonly id: string;
  name: string;
}

@Injectable()
class UserRepository {
  readonly #users = new Map<string, User>([
    ["1", { id: "1", name: "Ada" }],
    ["2", { id: "2", name: "Grace" }],
  ]);

  find(id: string): User | undefined {
    console.log(`[repository] load user ${id}`);
    return this.#users.get(id);
  }

  rename(id: string, name: string): User | undefined {
    const user = this.#users.get(id);
    if (!user) return undefined;
    const next = { ...user, name };
    this.#users.set(id, next);
    return next;
  }
}

@Injectable(Cache, UserRepository)
class UserService {
  constructor(
    private readonly cache: Cache,
    private readonly repository: UserRepository,
  ) {}

  async find(id: string): Promise<User | undefined> {
    return await this.cache.getOrSet(`user:${id}`, () => this.repository.find(id), { ttl: 30_000 });
  }

  async rename(id: string, name: string): Promise<User | undefined> {
    const user = this.repository.rename(id, name);
    if (user) await this.cache.del(`user:${id}`);
    return user;
  }
}

const cacheModule = CacheModule.forRoot({
  namespace: "example",
  defaultTtl: 60_000,
  local: {
    maxEntries: 1_000,
  },
});

const usersModule = defineModule({
  name: "Users",
  imports: [cacheModule],
  providers: [UserRepository, UserService],
  exports: [UserService],
});

const app = createApp(
  { name: "Example", imports: [usersModule, cacheModule] },
  { logger: createLogger() },
);

try {
  await app.init();
  await app.start();

  const users = app.get(UserService);
  const cache = app.get(Cache);

  console.log("first read:", await users.find("1"));
  console.log("second read (cache hit):", await users.find("1"));
  console.log("remaining TTL:", await cache.getTtl("user:1"), "ms");

  await users.rename("1", "Ada Lovelace");
  console.log("after rename + invalidate:", await users.find("1"));

  const removed = await cache.delByPattern("user:*");
  console.log("pattern delete removed:", removed, "keys");
  console.log("after pattern delete:", await users.find("1"));

  console.log("keys:", await cache.getKeys());
} finally {
  await app.close();
}
