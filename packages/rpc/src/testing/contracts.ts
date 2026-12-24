import { createRpcClient } from "../client/index.ts";
import { type RpcClient, type RpcClientOptions } from "../client/types.ts";
import type { RpcCodec } from "../codec.ts";
import type { RpcRouter } from "../procedure.ts";
import type { RpcServer } from "../server/index.ts";
import { isFunc, isString, isUint8Array } from "@sunxjs/core/internal";

/** 支持零端口内存直连的测试目标：`RpcServer`、`HttpApp`（含 `inject()`）或任意 `fetch` 函数。 */
export type RpcTestTarget<TRouter extends RpcRouter<any> = RpcRouter<any>> =
  | RpcServer<TRouter>
  | { readonly inject: (request: Request) => Promise<Response> }
  | { readonly fetch: (request: Request) => Promise<Response> };

export interface TestRpcClientOptions extends Omit<RpcClientOptions, "baseUrl" | "fetch"> {
  /** 测试基础地址，默认 `"http://sunx.test/rpc"`（若传入 `RpcServer` 会自动拼接其 `prefix`）。 */
  readonly baseUrl?: string;
}

/**
 * 创建零端口、纯内存直连的端到端类型安全测试客户端：
 * - 传入 `RpcServer`：直调 `server.fetch(request)`；
 * - 传入 `@sunxjs/http` 的 `HttpApp`：直调 `app.inject(request)`，完整走通 HTTP 全局中间件、CORS、日志、追踪与 RPC 管线！
 */
export function createTestRpcClient<TRouter extends RpcRouter<any>>(
  target: RpcTestTarget<TRouter>,
  options: TestRpcClientOptions = {},
): RpcClient<TRouter> {
  const defaultPrefix =
    "prefix" in target && isString((target as { prefix?: unknown }).prefix)
      ? (target as { prefix: string }).prefix
      : "/rpc";
  const baseUrl = options.baseUrl ?? `http://sunx.test${defaultPrefix}`;

  const fetchAdapter: (request: Request) => Promise<Response> =
    "inject" in target && isFunc(target.inject)
      ? (request) => target.inject(request)
      : (request) => (target as { fetch: (req: Request) => Promise<Response> }).fetch(request);

  return createRpcClient<TRouter>({
    ...options,
    baseUrl,
    fetch: fetchAdapter,
  });
}

function assertEq<T>(caseName: string, actual: T, expected: T): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      `RpcCodec contract failed [${caseName}]: expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`,
    );
  }
}

/**
 * 验证自定义 `RpcCodec` 实现的通用契约套件（子路径 `@sunxjs/rpc/testing`）：
 * 校验元数据、对象/数组/数字/布尔/空值/Unicode 往返一致性、嵌套结构以及非法负载报错行为。
 */
export function verifyRpcCodecContract(codec: RpcCodec): void {
  if (!codec || !isString(codec.name) || codec.name.trim().length === 0) {
    throw new Error("RpcCodec contract failed [name]: codec.name must be a non-empty string.");
  }
  if (!isString(codec.contentType) || !codec.contentType.includes("/")) {
    throw new Error(
      "RpcCodec contract failed [contentType]: codec.contentType must be a valid MIME type.",
    );
  }

  const samples: Array<[string, unknown]> = [
    ["plain object", { id: "u-1", name: "Ada Lovelace", active: true, score: 99.5 }],
    [
      "nested array",
      {
        tags: ["bun", "sunx", "rpc"],
        matrix: [
          [1, 2],
          [3, 4],
        ],
      },
    ],
    ["primitive zero & false & empty string", { zero: 0, no: false, empty: "", nil: null }],
    ["unicode & emoji", { greeting: "你好 Sunx ☀️🚀", multiLine: "a\nb\tc" }],
    ["envelope shape", { result: { items: [{ id: 1 }, { id: 2 }], total: 2 } }],
  ];

  for (const [name, sample] of samples) {
    const encoded = codec.encode(sample);
    if (!isString(encoded) && !isUint8Array(encoded)) {
      throw new Error(
        `RpcCodec contract failed [${name}]: encode() must return string or Uint8Array.`,
      );
    }
    const decoded = codec.decode(encoded);
    assertEq(name, decoded, sample);
  }

  // 非法输入不得静默返回脏数据，应抛出异常
  let threw = false;
  try {
    codec.decode(new Uint8Array([0xff, 0xfe, 0x00, 0x01, 0x7b]));
  } catch {
    threw = true;
  }
  if (!threw) {
    throw new Error(
      "RpcCodec contract failed [corrupted input]: decode() must throw on invalid payload.",
    );
  }
}
