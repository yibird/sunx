import { expect, test } from "bun:test";
import pkg from "../package.json";
import * as rootApi from "../index.ts";
import * as connectApi from "../src/connect/index.ts";
import * as testingApi from "../src/testing/contracts.ts";

test("@sunxjs/rpc package.json exports and root public API are fixed", () => {
  expect(pkg.exports).toEqual({
    ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
    "./connect": { types: "./dist/src/connect/index.d.ts", default: "./dist/src/connect/index.js" },
    "./testing": {
      types: "./dist/src/testing/contracts.d.ts",
      default: "./dist/src/testing/contracts.js",
    },
  });

  expect(Object.keys(rootApi).sort()).toEqual(
    [
      "JsonRpcCodec",
      "RPC_CODES",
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

test("@sunxjs/rpc/connect and @sunxjs/rpc/testing public APIs are fixed", () => {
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

test("RPC_CODES exposes all 16 canonical Connect/gRPC status codes", () => {
  expect(Object.keys(rootApi.RPC_CODES)).toHaveLength(16);
  const err = new rootApi.RpcTimeoutError(500);
  expect(err).toBeInstanceOf(rootApi.RpcError);
  expect(err.rpcCode).toBe(rootApi.RPC_CODES.DeadlineExceeded);
  expect(err.httpStatus).toBe(504);
});
