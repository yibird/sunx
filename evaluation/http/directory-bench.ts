import assert from "node:assert/strict";
import { createUsers } from "./users.ts";

// Only this process knows the disposable account and token. Include client costs, unlike oha.
let logged = 0;
await using app = await createUsers(() => logged++);
const server = await app.listen();
const base = new URL(server.url!);
assert.equal(base.hostname, "127.0.0.1");
const credentials = { email: "bench@example.org", password: crypto.randomUUID() };
async function post(path: string, input: object, status: number) {
  const res = await fetch(new URL(path, base), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(res.status, status);
  return res.json();
}
const account = await post("/auth/register", { ...credentials, name: "Ada", locale: "zh" }, 201);
const login = (await post("/auth/login", credentials, 200)) as { data: { token: string } };
const endpoint = new URL("/users/me", base);
const headers = { authorization: `Bearer ${login.data.token}` };
const rows = [];
for (let round = 0; round <= 5; round++) {
  const n = round === 0 ? 400 : 4000;
  const times: number[] = [];
  const before = logged;
  const start = performance.now();
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      for (let i = 0; i < n / 8; i++) {
        const begin = performance.now();
        const res = await fetch(endpoint, {
          headers,
          redirect: "error",
          signal: AbortSignal.timeout(2000),
        });
        const value = await res.json();
        times.push(performance.now() - begin);
        assert.equal(res.status, 200);
        assert.deepEqual(value, account);
      }
    }),
  );
  const duration = performance.now() - start;
  assert.equal(logged - before, n);
  assert.equal(times.length, n);
  times.sort((a, b) => a - b);
  if (round)
    rows.push({
      round,
      n,
      rps: Math.round((1000 * n) / duration),
      latency: [0.5, 0.9, 0.95, 0.99].map((p) => +times[Math.ceil(p * n) - 1]!.toFixed(4)),
    });
}
assert.equal(server.activeRequests, 0);
console.log(rows);
await Bun.write(
  new URL("./directory-results.json", import.meta.url),
  JSON.stringify(rows, null, 2) + "\n",
);
