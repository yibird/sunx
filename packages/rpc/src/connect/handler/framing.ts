import { readLimitedBytes } from "../../contracts.ts";
import {
  RpcCodecError,
  RpcError,
  RpcPayloadTooLargeError,
  RpcUnsupportedProtocolError,
} from "../../errors.ts";
import { createBackpressuredReadableStream } from "../../stream.ts";
import {
  decodeBase64Bytes,
  decodeEnvelopeFrames,
  encodeBase64Bytes,
  encodeConnectEndStreamFrame,
  encodeConnectErrorJson,
  encodeGrpcWebTrailerFrame,
  type DetectedConnectProtocol,
} from "../protocol.ts";
import type { ConnectMessageCodec } from "./types.ts";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** 将 Connect 方法名首字母转为大写以匹配 Protobuf 规范路径。 */
export function capitalizeMethod(name: string): string {
  return name.length > 0 ? name[0]!.toUpperCase() + name.slice(1) : name;
}

/** 构造原生 HTTP/2 `application/grpc` 被拒绝时的 415 提示响应。 */
export function nativeGrpcRejectedResponse(contentType: string): Response {
  const err = new RpcUnsupportedProtocolError(
    contentType,
    `Native gRPC ("${contentType}") requires HTTP/2 response trailers, which Bun.serve does not natively support. ` +
      `Use Connect ("application/json", "application/proto", "application/connect+proto") or gRPC-Web ("application/grpc-web+proto", "application/grpc-web-text") instead.`,
  );
  return new Response(encodeConnectErrorJson(err) as Bun.BodyInit, {
    status: 415,
    headers: {
      "content-type": "application/json; charset=utf-8",
    },
  });
}

/** 将 Web `Request.body` 适配为外部 `@connectrpc/connect` 期望的 `AsyncIterable<Uint8Array>`。 */
export function requestBodyToAsyncIterable(request: Request): AsyncIterable<Uint8Array> {
  return {
    async *[Symbol.asyncIterator]() {
      if (!request.body) return;
      const reader = request.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) yield value;
        }
      } finally {
        reader.releaseLock();
      }
    },
  };
}

/** 将异步字节流转换为带背压与取消传播的 `ReadableStream<Uint8Array>`。 */
export function asyncIterableToReadableStream(
  iterable: AsyncIterable<Uint8Array>,
  signal?: AbortSignal,
): ReadableStream<Uint8Array> {
  return createBackpressuredReadableStream({
    source: iterable,
    signal,
    transform: (chunk) => chunk,
    onError: (error, controller) => {
      controller.error(error);
    },
  });
}

/** 按检测到的 Connect / gRPC-Web 协议与编解码器读取并反序列化请求消息。 */
export async function decodeConnectInput(
  request: Request,
  detected: DetectedConnectProtocol,
  codec: ConnectMessageCodec | undefined,
  maxBodyBytes: number,
): Promise<unknown> {
  const rawBytes = await readLimitedBytes(
    request,
    maxBodyBytes,
    (max, actual) => new RpcPayloadTooLargeError(max, actual),
  );

  let payloadBytes: Uint8Array;
  if (detected.streaming) {
    const wireBytes = detected.base64 ? decodeBase64Bytes(rawBytes) : rawBytes;
    const frames = decodeEnvelopeFrames(wireBytes, maxBodyBytes);
    payloadBytes = frames[0]?.data ?? new Uint8Array(0);
  } else {
    payloadBytes = rawBytes;
  }

  if (detected.format === "proto") {
    if (!codec?.fromBinary) {
      throw new RpcCodecError(
        `Binary protobuf codec (input.fromBinary) is not configured for "${detected.wire}" request.`,
        { httpStatus: 415 },
      );
    }
    try {
      return codec.fromBinary(payloadBytes);
    } catch (error) {
      throw new RpcCodecError(
        `Failed to decode protobuf request: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }

  // JSON format
  const text = textDecoder.decode(payloadBytes).trim();
  let jsonValue: unknown = {};
  if (text.length > 0) {
    try {
      jsonValue = JSON.parse(text);
    } catch (error) {
      throw new RpcCodecError(
        `Invalid JSON in Connect/gRPC-Web payload: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }
  if (codec?.fromJson) {
    try {
      return codec.fromJson(jsonValue);
    } catch (error) {
      throw new RpcCodecError(
        `Failed to parse Connect JSON message: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }
  return jsonValue;
}

/** 按检测到的协议格式（proto 二进制或 JSON）序列化响应消息。 */
export function encodeConnectMessage(
  value: unknown,
  detected: DetectedConnectProtocol,
  codec: ConnectMessageCodec | undefined,
): Uint8Array {
  if (detected.format === "proto") {
    if (!codec?.toBinary) {
      throw new RpcCodecError(
        `Binary protobuf codec (output.toBinary) is not configured for "${detected.wire}" response.`,
        { httpStatus: 500 },
      );
    }
    return codec.toBinary(value);
  }
  const jsonVal = codec?.toJson ? codec.toJson(value) : value;
  return textEncoder.encode(JSON.stringify(jsonVal ?? {}));
}

/** 按协议族（gRPC-Web trailer、Connect end-stream 或 Connect JSON）编码错误响应。 */
export function protocolErrorResponse(
  detected: DetectedConnectProtocol,
  error: RpcError,
  headers: Headers,
): Response {
  if (detected.family === "grpc-web") {
    headers.set("content-type", detected.responseContentType);
    const trailer = encodeGrpcWebTrailerFrame(error.rpcCode, error.message);
    const wire = detected.base64 ? encodeBase64Bytes(trailer) : trailer;
    // gRPC-Web 协议在 HTTP 200 + trailer frame 中携带 grpc-status 与 grpc-message
    return new Response(wire as Bun.BodyInit, { status: 200, headers });
  }
  if (detected.streaming) {
    headers.set("content-type", detected.responseContentType);
    return new Response(encodeConnectEndStreamFrame(error) as Bun.BodyInit, {
      status: 200,
      headers,
    });
  }
  headers.set("content-type", "application/json; charset=utf-8");
  return new Response(encodeConnectErrorJson(error) as Bun.BodyInit, {
    status: error.httpStatus,
    headers,
  });
}
