import { describe, expect, test } from "bun:test";
import { createEventBus } from "@sunxjs/core";
import {
  createRpcServer,
  createRpcStateKey,
  defaultJsonRpcCodec,
  defineProcedure,
  defineRpcRouter,
  grpcCodeToRpcCode,
  httpStatusToRpcCode,
  mergeRpcRouters,
  RPC_CODES,
  RPC_EVENTS,
  RpcClientError,
  RpcConfigurationError,
  RpcError,
  rpcCodeToGrpcCode,
  rpcCodeToHttpStatus,
  type RpcCodec,
  type RpcEventPayloadMap,
  type RpcInterceptor,
  type RpcObservation,
  type StandardSchemaV1,
} from "../index.ts";
import { createTestRpcClient, verifyRpcCodecContract } from "../src/testing/contracts.ts";

/** 零依赖 Standard Schema v1 校验器构造辅助（与 Zod / Valibot / ArkType 协议 100% 一致）。 */
function makeStandardSchema<T>(
  validate: (
    value: unknown,
  ) => { value: T } | { issues: Array<{ message: string; path?: Array<string | number> }> },
): StandardSchemaV1<T, T> {
  return {
    "~standard": {
      version: 1,
      vendor: "sunx-test",
      validate,
    },
  };
}

const idInput = makeStandardSchema<{ id: string }>((val) => {
  if (
    typeof val !== "object" ||
    val === null ||
    typeof (val as { id?: unknown }).id !== "string" ||
    (val as { id: string }).id.length === 0
  ) {
    return { issues: [{ message: "id must be a non-empty string", path: ["id"] }] };
  }
  return { value: { id: (val as { id: string }).id } };
});

const createUserInput = makeStandardSchema<{ name: string; age: number }>((val) => {
  if (typeof val !== "object" || val === null) return { issues: [{ message: "expected object" }] };
  const rec = val as Record<string, unknown>;
  const issues: Array<{ message: string; path?: Array<string | number> }> = [];
  if (typeof rec.name !== "string" || rec.name.length < 2)
    issues.push({ message: "name too short", path: ["name"] });
  if (typeof rec.age !== "number" || rec.age < 0)
    issues.push({ message: "age must be >= 0", path: ["age"] });
  if (issues.length > 0) return { issues };
  return { value: { name: rec.name as string, age: rec.age as number } };
});

describe("@sunxjs/rpc TypeScript end-to-end RPC", () => {
  test("supports nested routers, query (GET & POST), mutation, stream, and type-safe client", async () => {
    const db = new Map<string, { id: string; name: string; age: number }>([
      ["u-1", { id: "u-1", name: "Ada", age: 36 }],
    ]);

    const usersRouter = defineRpcRouter({
      getById: defineProcedure
        .input(idInput)
        .meta({ auth: "public" })
        .query(({ input, ctx }) => {
          ctx.responseHeaders.set("x-rpc-proc", ctx.procedure);
          const user = db.get(input.id);
          if (!user) throw new RpcError(RPC_CODES.NotFound, `User ${input.id} not found`);
          return user;
        }),

      create: defineProcedure.input(createUserInput).mutation(({ input }) => {
        const id = `u-${db.size + 1}`;
        const created = { id, ...input };
        db.set(id, created);
        return created;
      }),

      watch: defineProcedure.input(idInput).stream(async function* ({ input, signal }) {
        for (let seq = 1; seq <= 3; seq++) {
          if (signal.aborted) return;
          yield { userId: input.id, seq };
        }
      }),
    });

    const systemRouter = defineRpcRouter({
      ping: defineProcedure.query(() => ({ ok: true as const, ts: 123 })),
    });

    const appRouter = mergeRpcRouters(defineRpcRouter({ users: usersRouter }), systemRouter);

    const observations: RpcObservation[] = [];
    const events = createEventBus<RpcEventPayloadMap>();
    const firedEvents: string[] = [];
    for (const ev of Object.values(RPC_EVENTS)) {
      events.on(ev, () => {
        firedEvents.push(ev);
      });
    }

    const server = createRpcServer({
      router: appRouter,
      prefix: "/rpc",
      events,
      observer: {
        onCall: (obs) => {
          observations.push(obs);
        },
      },
    });

    expect(server.procedures).toEqual(["users.getById", "users.create", "users.watch", "ping"]);

    const client = createTestRpcClient<typeof appRouter>(server);

    // 1. Parameterless query (GET)
    const ping = await client.ping.query();
    expect(ping).toEqual({ ok: true, ts: 123 });

    // 2. Query with input (GET + POST)
    const ada = await client.users.getById.query({ id: "u-1" });
    expect(ada).toEqual({ id: "u-1", name: "Ada", age: 36 });

    const adaPost = await client.users.getById.query({ id: "u-1" }, { method: "POST" });
    expect(adaPost).toEqual(ada);

    // 3. Mutation (POST)
    const grace = await client.users.create.mutation({ name: "Grace", age: 42 });
    expect(grace).toEqual({ id: "u-2", name: "Grace", age: 42 });

    // 4. Server streaming (SSE)
    const received: Array<{ userId: string; seq: number }> = [];
    for await (const chunk of client.users.watch.stream({ id: "u-2" })) {
      received.push(chunk);
    }
    expect(received).toEqual([
      { userId: "u-2", seq: 1 },
      { userId: "u-2", seq: 2 },
      { userId: "u-2", seq: 3 },
    ]);

    // 5. Business RpcError propagation
    let caught: unknown;
    try {
      await client.users.getById.query({ id: "missing" });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(RpcClientError);
    expect((caught as RpcClientError).rpcCode).toBe(RPC_CODES.NotFound);
    expect((caught as RpcClientError).httpStatus).toBe(404);
    expect((caught as RpcClientError).procedure).toBe("users.getById");

    // 6. Direct in-process server.call() & server.caller()
    const direct = await server.call("users.getById", { id: "u-2" });
    expect(direct.name).toBe("Grace");
    const caller = server.caller();
    const viaCaller = await caller.users.getById.query({ id: "u-2" });
    expect(viaCaller.name).toBe("Grace");

    // 7. Observability & events fired cleanly
    expect(observations.length).toBeGreaterThanOrEqual(6);
    expect(firedEvents).toContain(RPC_EVENTS.CallStarted);
    expect(firedEvents).toContain(RPC_EVENTS.CallCompleted);
    expect(firedEvents).toContain(RPC_EVENTS.CallFailed);
    expect(firedEvents).toContain(RPC_EVENTS.StreamStarted);
    expect(firedEvents).toContain(RPC_EVENTS.StreamCompleted);

    await server.close();
  });

  test("validates input & output schemas, enforces HTTP methods, and supports GET->POST fallback", async () => {
    const outputSchema = makeStandardSchema<{ ok: boolean }>((val) => {
      if (
        typeof val === "object" &&
        val !== null &&
        typeof (val as { ok?: unknown }).ok === "boolean"
      ) {
        return { value: val as { ok: boolean } };
      }
      return { issues: [{ message: "expected { ok: boolean }" }] };
    });

    const router = defineRpcRouter({
      echo: defineProcedure
        .input((v) => {
          if (
            typeof v !== "object" ||
            v === null ||
            typeof (v as { text?: unknown }).text !== "string"
          ) {
            throw new Error("text required");
          }
          return { text: (v as { text: string }).text };
        })
        .query(({ input }) => ({ len: input.text.length })),
      mutateOnly: defineProcedure.mutation(() => ({ done: true })),
      badOutput: defineProcedure
        .output(outputSchema)
        .query(() => ({ ok: "nope" as unknown as boolean })),
    });

    const server = createRpcServer({ router });
    const client = createTestRpcClient<typeof router>(server, { maxGetUrlLength: 80 });

    // Input validation failure -> 400 invalid_argument with structured issues
    let inputErr: unknown;
    try {
      await client.echo.query({ text: 123 as unknown as string });
    } catch (e) {
      inputErr = e;
    }
    expect(inputErr).toBeInstanceOf(RpcClientError);
    expect((inputErr as RpcClientError).rpcCode).toBe(RPC_CODES.InvalidArgument);
    expect((inputErr as RpcClientError).httpStatus).toBe(400);
    expect((inputErr as RpcClientError).issues?.length).toBeGreaterThan(0);

    // Output validation failure -> 500 internal
    let outErr: unknown;
    try {
      await client.badOutput.query();
    } catch (e) {
      outErr = e;
    }
    expect(outErr).toBeInstanceOf(RpcClientError);
    expect((outErr as RpcClientError).rpcCode).toBe(RPC_CODES.Internal);
    expect((outErr as RpcClientError).httpStatus).toBe(500);

    // Long query input auto-upgrades GET -> POST cleanly
    const longText = "a".repeat(200);
    expect(await client.echo.query({ text: longText })).toEqual({ len: 200 });

    // Sending GET to mutation -> 405 Method Not Allowed
    const badMethodRes = await server.fetch(
      new Request("http://sunx.test/rpc/mutateOnly", { method: "GET" }),
    );
    expect(badMethodRes.status).toBe(405);
    expect(badMethodRes.headers.get("allow")).toBe("POST");
  });

  test("executes onion interceptors (global + procedure), shares typed state, and handles stream errors", async () => {
    const USER_KEY = createRpcStateKey<string>("user");
    const trace: string[] = [];

    const authInterceptor: RpcInterceptor = async (ctx, next) => {
      trace.push("global:before");
      const token = ctx.headers.get("authorization");
      if (ctx.meta.requireAuth && token !== "Bearer secret") {
        throw new RpcError(RPC_CODES.Unauthenticated, "Missing or invalid token");
      }
      ctx.set(USER_KEY, "ada");
      const out = await next();
      ctx.responseHeaders.set("x-handled-by", "sunx-rpc");
      trace.push("global:after");
      return out;
    };

    const procInterceptor: RpcInterceptor = async (_ctx, next) => {
      trace.push("proc:before");
      const out = await next();
      trace.push("proc:after");
      return out;
    };

    const router = defineRpcRouter({
      whoami: defineProcedure
        .meta({ requireAuth: true })
        .use(procInterceptor)
        .query(({ ctx }) => ({ user: ctx.get(USER_KEY) })),
      failingStream: defineProcedure.meta({ requireAuth: true }).stream(async function* () {
        yield { n: 1 };
        throw new RpcError(RPC_CODES.Internal, "stream exploded mid-way");
      }),
    });

    const server = createRpcServer({ router, interceptors: [authInterceptor] });

    // Unauthenticated call fails before handler
    const unauthClient = createTestRpcClient<typeof router>(server);
    await expect(unauthClient.whoami.query()).rejects.toMatchObject({
      rpcCode: RPC_CODES.Unauthenticated,
      httpStatus: 401,
    });

    // Pre-stream auth failure returns real HTTP 401 (not 200 SSE!)
    const preStreamRes = await server.fetch(
      new Request("http://sunx.test/rpc/failingStream", { method: "POST" }),
    );
    expect(preStreamRes.status).toBe(401);

    // Authenticated call executes full onion order
    trace.length = 0;
    const authClient = createTestRpcClient<typeof router>(server, {
      headers: () => ({ authorization: "Bearer secret" }),
    });
    expect(await authClient.whoami.query()).toEqual({ user: "ada" });
    expect(trace).toEqual(["global:before", "proc:before", "proc:after", "global:after"]);

    // Mid-stream error delivers chunk 1 then rejects with RpcClientError
    const chunks: Array<{ n: number }> = [];
    let streamErr: unknown;
    try {
      for await (const c of authClient.failingStream.stream()) {
        chunks.push(c);
      }
    } catch (e) {
      streamErr = e;
    }
    expect(chunks).toEqual([{ n: 1 }]);
    expect(streamErr).toBeInstanceOf(RpcClientError);
    expect((streamErr as RpcClientError).rpcCode).toBe(RPC_CODES.Internal);
  });

  test("enforces maxBodyBytes, server/client timeouts, and graceful shutdown drain", async () => {
    const router = defineRpcRouter({
      upload: defineProcedure.mutation(({ input }) => input),
      slow: defineProcedure.query(async ({ signal }) => {
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, 500);
          signal.addEventListener("abort", () => {
            clearTimeout(t);
            reject(signal.reason);
          });
        });
        return { ok: true };
      }),
    });

    const server = createRpcServer({
      router,
      maxBodyBytes: 64,
      timeoutMs: 40,
    });

    // Oversized body -> 413 Payload Too Large (resource_exhausted)
    const bigRes = await server.fetch(
      new Request("http://sunx.test/rpc/upload", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ data: "x".repeat(200) }),
      }),
    );
    expect(bigRes.status).toBe(413);
    const bigJson = (await bigRes.json()) as { error: { rpcCode: string } };
    expect(bigJson.error.rpcCode).toBe(RPC_CODES.ResourceExhausted);

    // Timeout -> 504 deadline_exceeded
    const client = createTestRpcClient<typeof router>(server);
    await expect(client.slow.query()).rejects.toMatchObject({
      rpcCode: RPC_CODES.DeadlineExceeded,
      httpStatus: 504,
    });

    // After close() -> 503 unavailable
    await server.close();
    expect(server.state).toBe("closed");
    const closedRes = await server.fetch(new Request("http://sunx.test/rpc/slow"));
    expect(closedRes.status).toBe(503);
  });

  test("rejects forbidden route segments and passes verifyRpcCodecContract on default & custom codecs", () => {
    expect(() =>
      defineRpcRouter({
        constructor: defineProcedure.query(() => 1),
      } as never),
    ).toThrow(RpcConfigurationError);

    const withOwnProto = Object.defineProperty({}, "__proto__", {
      value: defineProcedure.query(() => 1),
      enumerable: true,
    });
    expect(() => defineRpcRouter(withOwnProto as never)).toThrow(RpcConfigurationError);

    expect(() =>
      defineRpcRouter({
        "bad.name": defineProcedure.query(() => 1),
      }),
    ).toThrow(RpcConfigurationError);

    // Default JsonRpcCodec passes contract
    verifyRpcCodecContract(defaultJsonRpcCodec);

    // Custom prefixed codec passes contract
    const customCodec: RpcCodec = {
      name: "prefixed-json",
      contentType: "application/vnd.sunx+json",
      encode: (val) => `SUNX:${JSON.stringify(val)}`,
      decode: (raw) => {
        const s = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
        if (!s.startsWith("SUNX:")) throw new Error("bad magic");
        return JSON.parse(s.slice(5));
      },
    };
    verifyRpcCodecContract(customCodec);

    // Canonical code conversions roundtrip
    expect(rpcCodeToHttpStatus(RPC_CODES.NotFound)).toBe(404);
    expect(httpStatusToRpcCode(429)).toBe(RPC_CODES.ResourceExhausted);
    expect(grpcCodeToRpcCode(rpcCodeToGrpcCode(RPC_CODES.PermissionDenied))).toBe(
      RPC_CODES.PermissionDenied,
    );
  });
});
