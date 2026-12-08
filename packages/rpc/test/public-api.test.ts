import { expect, test } from "bun:test";
import pkg from "../package.json";
import * as rootApi from "../index.ts";
import * as connectApi from "../src/connect/index.ts";
import * as testingApi from "../src/testing/contracts.ts";

test("@sunx/rpc package.json exports and root public API are fixed", () => {
  expect(pkg.exports).toEqual({
    ".": "./index.ts",
    "./connect": "./src/connect/index.ts",
    "./testing": "./src/testing/contracts.ts",
  });

  expect(Object.keys(rootApi).sort()).toEqual(
    [
      "JsonRpcCodec",
      "RPC_CODES",
      "RPC_ERROR_CODES",
      "RPC_EVENTS",
      "RpcClientError",
      "RpcClosedError",
      "RpcCodecError",
      "RpcConfigurationError",
      "RpcError",
      "RpcMethodNotAllowedError",
      "RpcMiddleware",
      "RpcModule",
      "RpcPayloadTooLargeError",
      "RpcProcedureNotFoundError",
      "RpcServer",
      "RpcTimeoutError",
      "RpcUnsupportedProtocolError",
      "RpcValidationError",
      "createRpcClient",
      "createRpcServer",
      "createRpcStateKey",
      "defaultJsonRpcCodec",
      "defineProcedure",
      "defineRpcRouter",
      "flattenRpcRouter",
      "grpcCodeToRpcCode",
      "httpStatusToRpcCode",
      "isRpcProcedure",
      "isRpcRouter",
      "isRpcStatusCode",
      "isStandardSchema",
      "mergeRpcRouters",
      "normalizeRpcError",
      "rpcCodeToGrpcCode",
      "rpcCodeToHttpStatus",
      "rpcMiddleware",
      "serializeRpcErrorEnvelope",
    ].sort(),
  );
  expect((rootApi as Record<string, unknown>).default).toBeUndefined();
});

test("@sunx/rpc/connect and @sunx/rpc/testing public APIs are fixed", () => {
  expect(Object.keys(connectApi).sort()).toEqual(
    [
      "CONNECT_FLAG_END_STREAM",
      "ConnectMiddleware",
      "ConnectModule",
      "ConnectServer",
      "ENVELOPE_FLAG_COMPRESSED",
      "GRPC_WEB_FLAG_TRAILER",
      "connectMiddleware",
      "createConnectServer",
      "decodeBase64Bytes",
      "decodeEnvelopeFrames",
      "decodeGrpcWebTrailers",
      "defineConnectServerStream",
      "defineConnectService",
      "defineConnectUnary",
      "detectConnectProtocol",
      "encodeBase64Bytes",
      "encodeConnectEndStreamFrame",
      "encodeConnectErrorJson",
      "encodeEnvelopeFrame",
      "encodeGrpcWebTrailerFrame",
      "isNativeGrpcContentType",
      "normalizeMediaType",
    ].sort(),
  );

  expect(Object.keys(testingApi).sort()).toEqual(["createTestRpcClient", "verifyRpcCodecContract"]);
});

test("RPC_ERROR_CODES stay strictly within SXP12000–SXP12999", () => {
  for (const code of Object.values(rootApi.RPC_ERROR_CODES)) {
    expect(code).toMatch(/^SXP12\d{3}$/);
  }
  expect(Object.keys(rootApi.RPC_CODES)).toHaveLength(16);
});
