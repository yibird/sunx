import { describe, expect, test } from "bun:test";
import { RPC_CODES, RpcError } from "../index.ts";
import {
  CONNECT_FLAG_END_STREAM,
  createConnectServer,
  decodeBase64Bytes,
  decodeEnvelopeFrames,
  decodeGrpcWebTrailers,
  defineConnectService,
  encodeBase64Bytes,
  encodeEnvelopeFrame,
  GRPC_WEB_FLAG_TRAILER,
  isNativeGrpcContentType,
  type ConnectMessageCodec,
  type ConnectRouterLike,
} from "../src/connect/index.ts";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** 轻量自定义二进制 Protobuf 风格消息编解码器（验证 `application/proto` 与 `grpc-web+proto` 二进制帧）。 */
const binaryGreetingCodec: ConnectMessageCodec<{ name?: string; message?: string }> = {
  fromBinary(bytes) {
    return JSON.parse(textDecoder.decode(bytes)) as { name?: string; message?: string };
  },
  toBinary(value) {
    return textEncoder.encode(JSON.stringify(value));
  },
};

describe("@sunxjs/rpc/connect (Connect & gRPC-Web protocols)", () => {
  const greeterService = defineConnectService({
    typeName: "acme.greeter.v1.GreeterService",
    methods: {
      SayHello: {
        kind: "unary",
        input: binaryGreetingCodec,
        output: binaryGreetingCodec,
        handler(req: { name: string }, ctx) {
          ctx.responseHeaders.set("x-connect-svc", "greeter");
          if (req.name === "forbidden") {
            throw new RpcError(RPC_CODES.PermissionDenied, "Access denied for user");
          }
          return { message: `Hello, ${req.name}!` };
        },
      },
      StreamGreetings: {
        kind: "server_streaming",
        input: binaryGreetingCodec,
        output: binaryGreetingCodec,
        async *handler(req: { name: string }) {
          yield { message: `Hi #1 ${req.name}` };
          if (req.name === "fail-mid") {
            throw new RpcError(RPC_CODES.Unavailable, "downstream crashed");
          }
          yield { message: `Hi #2 ${req.name}` };
        },
      },
    },
  });

  test("rejects native HTTP/2 application/grpc with 415 Unsupported Media Type (matching dunx)", async () => {
    expect(isNativeGrpcContentType("application/grpc")).toBe(true);
    expect(isNativeGrpcContentType("application/grpc+proto")).toBe(true);
    expect(isNativeGrpcContentType("application/grpc-web+proto")).toBe(false);
    expect(isNativeGrpcContentType("application/json")).toBe(false);

    const server = createConnectServer({ services: [greeterService] });

    const res = await server.fetch(
      new Request("http://sunx.test/acme.greeter.v1.GreeterService/SayHello", {
        method: "POST",
        headers: { "content-type": "application/grpc+proto" },
        body: new Uint8Array([0, 0, 0, 0, 0]),
      }),
    );

    expect(res.status).toBe(415);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe("unimplemented");
    expect(body.message).toContain("HTTP/2");
    expect(body.message).toContain("Connect");
    expect(body.message).toContain("gRPC-Web");
  });

  test("serves Connect Unary JSON and Connect Unary Protobuf binary", async () => {
    const server = createConnectServer({ services: [greeterService] });

    // 1. Connect Unary JSON
    const jsonRes = await server.fetch(
      new Request("http://sunx.test/acme.greeter.v1.GreeterService/SayHello", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Ada" }),
      }),
    );
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.headers.get("x-connect-svc")).toBe("greeter");
    expect(await jsonRes.json()).toEqual({ message: "Hello, Ada!" });

    // 2. Connect Unary Error -> standard Connect JSON error { code, message } + HTTP 403
    const errRes = await server.fetch(
      new Request("http://sunx.test/acme.greeter.v1.GreeterService/SayHello", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "forbidden" }),
      }),
    );
    expect(errRes.status).toBe(403);
    expect(await errRes.json()).toEqual({
      code: "permission_denied",
      message: "Access denied for user",
    });

    // 3. Connect Unary Protobuf Binary (application/proto)
    const protoRes = await server.fetch(
      new Request("http://sunx.test/acme.greeter.v1.GreeterService/SayHello", {
        method: "POST",
        headers: { "content-type": "application/proto" },
        body: binaryGreetingCodec.toBinary!({ name: "Grace" }) as Bun.BodyInit,
      }),
    );
    expect(protoRes.status).toBe(200);
    expect(protoRes.headers.get("content-type")).toBe("application/proto");
    const protoOut = binaryGreetingCodec.fromBinary!(new Uint8Array(await protoRes.arrayBuffer()));
    expect(protoOut).toEqual({ message: "Hello, Grace!" });
  });

  test("serves Connect Server Streaming (application/connect+json) with 5-byte envelopes & end-stream frame", async () => {
    const server = createConnectServer({ services: [greeterService] });
    const reqFrame = encodeEnvelopeFrame(
      0x00,
      textEncoder.encode(JSON.stringify({ name: "Linus" })),
    );

    const res = await server.fetch(
      new Request("http://sunx.test/acme.greeter.v1.GreeterService/StreamGreetings", {
        method: "POST",
        headers: { "content-type": "application/connect+json" },
        body: reqFrame as Bun.BodyInit,
      }),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/connect+json");
    const frames = decodeEnvelopeFrames(new Uint8Array(await res.arrayBuffer()));
    expect(frames).toHaveLength(3);
    expect(frames[0]!.flags).toBe(0x00);
    expect(JSON.parse(textDecoder.decode(frames[0]!.data))).toEqual({ message: "Hi #1 Linus" });
    expect(JSON.parse(textDecoder.decode(frames[1]!.data))).toEqual({ message: "Hi #2 Linus" });
    expect(frames[2]!.flags).toBe(CONNECT_FLAG_END_STREAM);
    expect(JSON.parse(textDecoder.decode(frames[2]!.data))).toEqual({});

    // Mid-stream error encoded in Connect end-stream frame
    const failReq = encodeEnvelopeFrame(
      0x00,
      textEncoder.encode(JSON.stringify({ name: "fail-mid" })),
    );
    const failRes = await server.fetch(
      new Request("http://sunx.test/acme.greeter.v1.GreeterService/StreamGreetings", {
        method: "POST",
        headers: { "content-type": "application/connect+json" },
        body: failReq as Bun.BodyInit,
      }),
    );
    const failFrames = decodeEnvelopeFrames(new Uint8Array(await failRes.arrayBuffer()));
    expect(failFrames).toHaveLength(2);
    expect(failFrames[1]!.flags).toBe(CONNECT_FLAG_END_STREAM);
    expect(JSON.parse(textDecoder.decode(failFrames[1]!.data))).toEqual({
      error: { code: "unavailable", message: "downstream crashed" },
    });
  });

  test("serves gRPC-Web binary (application/grpc-web+proto) and Base64 text (application/grpc-web-text)", async () => {
    const server = createConnectServer({ services: [greeterService] });

    // 1. gRPC-Web Binary Unary
    const reqBytes = encodeEnvelopeFrame(0x00, binaryGreetingCodec.toBinary!({ name: "Ken" }));
    const res = await server.fetch(
      new Request("http://sunx.test/acme.greeter.v1.GreeterService/SayHello", {
        method: "POST",
        headers: { "content-type": "application/grpc-web+proto" },
        body: reqBytes as Bun.BodyInit,
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/grpc-web+proto");
    const frames = decodeEnvelopeFrames(new Uint8Array(await res.arrayBuffer()));
    expect(frames).toHaveLength(2);
    expect(binaryGreetingCodec.fromBinary!(frames[0]!.data)).toEqual({ message: "Hello, Ken!" });
    expect(frames[1]!.flags).toBe(GRPC_WEB_FLAG_TRAILER);
    expect(decodeGrpcWebTrailers(frames[1]!.data)).toEqual({ "grpc-status": "0" });

    // 2. gRPC-Web Error carries grpc-status: 7 (PERMISSION_DENIED) in trailer frame
    const errReq = encodeEnvelopeFrame(0x00, binaryGreetingCodec.toBinary!({ name: "forbidden" }));
    const errRes = await server.fetch(
      new Request("http://sunx.test/acme.greeter.v1.GreeterService/SayHello", {
        method: "POST",
        headers: { "content-type": "application/grpc-web+proto" },
        body: errReq as Bun.BodyInit,
      }),
    );
    expect(errRes.status).toBe(200);
    const errFrames = decodeEnvelopeFrames(new Uint8Array(await errRes.arrayBuffer()));
    expect(errFrames).toHaveLength(1);
    expect(decodeGrpcWebTrailers(errFrames[0]!.data)).toEqual({
      "grpc-status": "7",
      "grpc-message": "Access denied for user",
    });

    // 3. gRPC-Web Base64 Text (application/grpc-web-text+proto)
    const textReq = encodeBase64Bytes(
      encodeEnvelopeFrame(0x00, binaryGreetingCodec.toBinary!({ name: "Dennis" })),
    );
    const textRes = await server.fetch(
      new Request("http://sunx.test/acme.greeter.v1.GreeterService/SayHello", {
        method: "POST",
        headers: { "content-type": "application/grpc-web-text+proto" },
        body: textReq as Bun.BodyInit,
      }),
    );
    expect(textRes.status).toBe(200);
    expect(textRes.headers.get("content-type")).toBe("application/grpc-web-text+proto");
    const rawDecoded = decodeBase64Bytes(new Uint8Array(await textRes.arrayBuffer()));
    const textFrames = decodeEnvelopeFrames(rawDecoded);
    expect(binaryGreetingCodec.fromBinary!(textFrames[0]!.data)).toEqual({
      message: "Hello, Dennis!",
    });
    expect(decodeGrpcWebTrailers(textFrames[1]!.data)["grpc-status"]).toBe("0");
  });

  test("bridges optional @connectrpc/connect router via routes callback", async () => {
    const fakeCreateConnectRouter = (): ConnectRouterLike => {
      const handlers: ConnectRouterLike["handlers"][number][] = [];
      return {
        handlers,
        service(_schema, impl) {
          const fn = impl.echo as (payload: { text: string }) => { echoed: string };
          const handler = Object.assign(
            async (req: { body: AsyncIterable<Uint8Array> }) => {
              const chunks: Uint8Array[] = [];
              for await (const c of req.body) chunks.push(c);
              const parsed = JSON.parse(textDecoder.decode(Buffer.concat(chunks))) as {
                text: string;
              };
              const out = textEncoder.encode(JSON.stringify(fn(parsed)));
              return {
                status: 200,
                header: new Headers({ "content-type": "application/json" }),
                body: (async function* () {
                  yield out;
                })(),
              };
            },
            { requestPath: "/acme.echo.v1.EchoService/Echo" },
          );
          handlers.push(handler);
          return this;
        },
        rpc() {
          return this;
        },
      };
    };

    const server = createConnectServer({
      createConnectRouter: fakeCreateConnectRouter,
      routes(router) {
        router.service(
          { typeName: "acme.echo.v1.EchoService" },
          {
            echo: (req: { text: string }) => ({ echoed: req.text.toUpperCase() }),
          },
        );
      },
    });

    const okRes = await server.fetch(
      new Request("http://sunx.test/acme.echo.v1.EchoService/Echo", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "sunx" }),
      }),
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ echoed: "SUNX" });

    // Native gRPC is STILL rejected with 415 before touching external handler!
    const grpcRes = await server.fetch(
      new Request("http://sunx.test/acme.echo.v1.EchoService/Echo", {
        method: "POST",
        headers: { "content-type": "application/grpc" },
      }),
    );
    expect(grpcRes.status).toBe(415);
  });
});
