import { describe, expect, test } from "bun:test";
import { defineModule } from "@sunxjs/core";
import {
  createRpcClient,
  createRpcServer,
  defineProcedure,
  defineRpcRouter,
  RPC_CODES,
  RpcClientError,
} from "../index.ts";
import { readLimitedBytes } from "../src/contracts.ts";
import {
  ConnectModule,
  ConnectServer,
  defineConnectService,
  encodeEnvelopeFrame,
} from "../src/connect/index.ts";

describe("@sunxjs/rpc Group B regressions", () => {
  test("RpcServer.middleware exposes pathPrefix, skips signal/scope on non-matching paths, and reuses externalScope", async () => {
    const router = defineRpcRouter({
      hello: defineProcedure.query(({ ctx }) => ({
        hasScope: ctx.scope !== undefined,
      })),
    });
    const server = createRpcServer({ router, prefix: "/rpc" });
    const mw = server.middleware();
    expect(mw.pathPrefix).toBe("/rpc");

    let signalAccessed = 0;
    let scopeAccessed = 0;
    const fakeNonMatchCtx = {
      req: new Request("http://local/api/users"),
      method: "GET",
      path: "/api/users",
      headers: new Headers(),
      get signal(): AbortSignal {
        signalAccessed++;
        return new AbortController().signal;
      },
      get scope(): never {
        scopeAccessed++;
        throw new Error("scope must not be accessed");
      },
    };
    const nextRes = await mw.handle(fakeNonMatchCtx, async () => new Response("rest"));
    expect(await nextRes.text()).toBe("rest");
    expect(signalAccessed).toBe(0);
    expect(scopeAccessed).toBe(0);

    // On a matched RPC request that touches ctx.scope, externalScope is reused instead of throwing/creating a second scope
    const extScope = { id: "external-scope" };
    const matchedCtx = {
      req: new Request("http://local/rpc/hello", { method: "GET" }),
      method: "GET",
      path: "/rpc/hello",
      headers: new Headers(),
      get signal(): AbortSignal {
        signalAccessed++;
        return new AbortController().signal;
      },
      get scope() {
        scopeAccessed++;
        return extScope as never;
      },
    };
    const rpcRes = await mw.handle(matchedCtx, async () => new Response("nope"));
    expect(rpcRes.status).toBe(200);
    expect(await rpcRes.json()).toEqual({ result: { hasScope: true } });
    expect(scopeAccessed).toBe(1);
    await server.close();
  });

  test("ConnectServer streaming applies backpressure and finalizes upstream iterator on cancel", async () => {
    let produced = 0;
    let finalized = 0;
    const server = new ConnectServer({
      prefix: "/connect",
      services: [
        defineConnectService({
          typeName: "acme.stream.v1.StreamService",
          methods: {
            Numbers: {
              kind: "server_streaming",
              handler: async function* () {
                try {
                  for (let i = 0; i < 500; i++) {
                    produced++;
                    yield { n: i };
                  }
                } finally {
                  finalized++;
                }
              },
            },
          },
        }),
      ],
    });
    const mw = server.middleware();
    expect(mw.pathPrefix).toBe("/connect");

    const res = await server.fetch(
      new Request("http://local/connect/acme.stream.v1.StreamService/Numbers", {
        method: "POST",
        headers: { "content-type": "application/connect+json" },
        body: encodeEnvelopeFrame(0x00, new TextEncoder().encode("{}")) as Bun.BodyInit,
      }),
    );
    expect(res.status).toBe(200);
    await new Promise((r) => setTimeout(r, 40));
    expect(produced).toBeGreaterThan(0);
    expect(produced).toBeLessThanOrEqual(4);

    await res.body!.cancel();
    await server.drain(200);
    expect(finalized).toBe(1);
    await server.close();
  });

  test("readLimitedBytes uses Content-Length fast-path and still guards lying headers", async () => {
    const req = new Request("http://local/", {
      method: "POST",
      headers: { "content-length": "5" },
      body: "hello",
    });
    const bytes = await readLimitedBytes(req, 10, (max, actual) => new Error(`${actual}>${max}`));
    expect(new TextDecoder().decode(bytes)).toBe("hello");

    const lying = new Request("http://local/", {
      method: "POST",
      headers: { "content-length": "2" },
      body: "too-big-body",
    });
    await expect(
      readLimitedBytes(lying, 4, (max, actual) => new Error(`${actual}>${max}`)),
    ).rejects.toThrow("12>4");
  });

  test("RpcClient guards inspection properties and throws RpcClientError on non-leaf branch invocation", () => {
    const _router = defineRpcRouter({
      users: defineRpcRouter({
        get: defineProcedure.query(() => ({ ok: true })),
      }),
    });
    const client = createRpcClient<typeof _router>({ baseUrl: "http://local/rpc" }) as Record<
      PropertyKey,
      unknown
    >;

    for (const prop of [
      "then",
      "toJSON",
      "toString",
      "valueOf",
      "constructor",
      "__v_isRef",
      "$$typeof",
      Symbol.toPrimitive,
    ]) {
      expect(client[prop]).toBeUndefined();
    }

    const invokeRoot = client as unknown as () => unknown;
    expect(() => invokeRoot()).toThrow(RpcClientError);
    try {
      (client.users as () => unknown)();
      expect.unreachable("Should throw RpcClientError");
    } catch (err) {
      expect(err).toBeInstanceOf(RpcClientError);
      expect((err as RpcClientError).rpcCode).toBe(RPC_CODES.InvalidArgument);
      expect((err as RpcClientError).message).toContain("users");
    }
    expect(() => (client.users as Record<string, () => unknown>).get!()).toThrow(RpcClientError);
    expect(() =>
      (client.users as Record<string, Record<string, () => unknown>>).get!.post!.call(null),
    ).toThrow(RpcClientError);
  });

  test("defineProcedure accepts ~sunx.schema SchemaAdapter", async () => {
    const adapter = {
      "~sunx.schema": "adapter" as const,
      validate: (value: unknown) => {
        const obj = value as { name?: unknown };
        return typeof obj?.name === "string"
          ? { value: { name: obj.name.toUpperCase() } }
          : { issues: [{ message: "name must be a string", path: ["name"] }] };
      },
    };
    const router = defineRpcRouter({
      shout: defineProcedure
        .input(adapter)
        .query(({ input }) => ({ shouted: (input as { name: string }).name })),
    });
    const server = createRpcServer({ router });
    expect(await server.call("shout", { name: "sunx" })).toEqual({ shouted: "SUNX" });
    await expect(server.call("shout", { name: 123 as never })).rejects.toMatchObject({
      rpcCode: RPC_CODES.InvalidArgument,
    });
    await server.close();
  });

  test("ConnectModule exposes rootToken: ConnectServer", () => {
    const svc = defineConnectService({
      typeName: "acme.ping.v1.PingService",
      methods: {
        Ping: { kind: "unary", handler: () => ({ ok: true }) },
      },
    });
    const mod = ConnectModule.forRoot({ services: [svc] });
    expect(mod.rootToken).toBe(ConnectServer);
    const asyncMod = ConnectModule.forRootAsync({ useFactory: () => ({ services: [svc] }) });
    expect(asyncMod.rootToken).toBe(ConnectServer);
    void defineModule({ name: "Unused" });
  });
});
