import { describe, expect, test } from "bun:test";
import { RPC_CODES, RpcError } from "@sunxjs/rpc";
import { rpcTelemetry } from "../src/rpc.ts";
import type { Telemetry, TelemetryAttributes } from "../src/telemetry.ts";

describe("rpcTelemetry", () => {
  test("records calls, duration, stream chunks, and errors with low-cardinality attributes", () => {
    const counters: Array<{ name: string; value: number; attrs?: TelemetryAttributes }> = [];
    const histograms: Array<{ name: string; value: number; attrs?: TelemetryAttributes }> = [];

    const telemetry: Telemetry = {
      counter(name, value = 1, attrs) {
        counters.push({ name, value, attrs });
      },
      histogram(name, value, attrs) {
        histograms.push({ name, value, attrs });
      },
    };

    const observer = rpcTelemetry(telemetry, { attributes: { service: "orders" } });

    observer.onCall?.({
      procedure: "users.watch",
      kind: "stream",
      protocol: "sunx-rpc",
      outcome: "success",
      durationMs: 42.5,
      chunks: 3,
    });

    observer.onCall?.({
      procedure: "acme.user.v1.UserService/GetUser",
      kind: "mutation",
      protocol: "connect",
      outcome: "error",
      durationMs: 8.2,
      rpcCode: RPC_CODES.NotFound,
      error: new RpcError(RPC_CODES.NotFound, "user missing"),
    });

    expect(counters).toHaveLength(4);
    expect(counters[0]).toEqual({
      name: "rpc.server.calls",
      value: 1,
      attrs: {
        service: "orders",
        "rpc.system": "sunx-rpc",
        "rpc.method": "users.watch",
        "rpc.kind": "stream",
        "rpc.outcome": "success",
      },
    });
    expect(counters[1]).toEqual({
      name: "rpc.server.stream.chunks",
      value: 3,
      attrs: counters[0]!.attrs,
    });
    expect(counters[2]!.name).toBe("rpc.server.calls");
    expect(counters[3]).toEqual({
      name: "rpc.server.errors",
      value: 1,
      attrs: {
        service: "orders",
        "rpc.system": "connect",
        "rpc.method": "acme.user.v1.UserService/GetUser",
        "rpc.kind": "mutation",
        "rpc.outcome": "error",
        "rpc.status_code": "not_found",
        "error.type": "RpcError",
      },
    });
    expect(histograms).toHaveLength(2);
    expect(histograms[0]!.value).toBe(42.5);
  });

  test("isolates throwing telemetry adapters", () => {
    const observer = rpcTelemetry({
      counter() {
        throw new Error("metrics down");
      },
      histogram() {
        throw new Error("hist down");
      },
    });

    expect(() =>
      observer.onCall?.({
        procedure: "health",
        kind: "query",
        protocol: "sunx-rpc",
        outcome: "success",
        durationMs: 1,
      }),
    ).not.toThrow();
  });
});
