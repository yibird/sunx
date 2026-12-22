import type { EventBus, Logger, ModuleRef, ScopeContext } from "@sunxjs/core";
import type {
  RpcCallContext,
  RpcObservation,
  RpcObserver,
  RpcProcedureMeta,
} from "../../contracts.ts";
import { normalizeRpcError, RpcConfigurationError, RpcError } from "../../errors.ts";
import { RPC_CODES } from "../../status.ts";
import { RPC_EVENTS, type RpcEventPayloadMap } from "../../events.ts";
import { bindAbort, trackActive } from "../../lifecycle.ts";
import {
  composeInterceptors,
  createRpcCallContext,
  emitRpcEvent,
  notifyRpcObservers,
} from "../../shared.ts";
import { createBackpressuredReadableStream } from "../../stream.ts";
import {
  encodeBase64Bytes,
  encodeConnectEndStreamFrame,
  encodeEnvelopeFrame,
  encodeGrpcWebTrailerFrame,
  type DetectedConnectProtocol,
} from "../protocol.ts";
import { encodeConnectMessage, protocolErrorResponse } from "./framing.ts";
import type {
  CompiledConnectMethod,
  ConnectServerStreamMethodDefinition,
  ConnectUnaryMethodDefinition,
} from "./types.ts";

interface ConnectCallsHost {
  readonly timeoutMs: number;
  readonly exposeInternalErrors: boolean;
  readonly observers: readonly RpcObserver[];
  readonly logger: Logger | undefined;
  readonly events: EventBus<RpcEventPayloadMap> | undefined;
  readonly moduleRef: ModuleRef | undefined;
  readonly activeControllers: Set<AbortController>;
  readonly activeWork: Set<Promise<unknown>>;
}

export class ConnectCalls {
  constructor(private readonly host: ConnectCallsHost) {}

  async executeConnectUnary(
    compiled: CompiledConnectMethod,
    input: unknown,
    detected: DetectedConnectProtocol,
    request: Request,
    getExternalSignal: (() => AbortSignal | undefined) | undefined,
    getExternalScope: (() => ScopeContext | undefined) | undefined,
    httpContext: unknown,
  ): Promise<Response> {
    const responseHeaders = new Headers();
    const controller = new AbortController();
    const cleanupSignal = bindAbort(
      controller,
      getExternalSignal?.() ?? request.signal,
      this.host.timeoutMs,
    );
    let ownedScope: ScopeContext | undefined;
    const startedAt = performance.now();

    const ctx = this.#createCallContext({
      procedure: compiled.procedure,
      kind: "mutation",
      protocol: detected.family,
      request,
      headers: request.headers,
      responseHeaders,
      signal: controller.signal,
      meta: compiled.definition.meta ?? Object.freeze({}),
      httpContext,
      getScope: () => {
        if (this.host.moduleRef) {
          if (!ownedScope) ownedScope = this.host.moduleRef.createScope("request");
          return ownedScope;
        }
        if (getExternalScope) {
          const ext = getExternalScope();
          if (ext) return ext;
        }
        throw new RpcConfigurationError("No @sunxjs/core ModuleRef attached to ConnectServer.");
      },
    });

    if (this.host.events) {
      this.#emitEvent(RPC_EVENTS.CallStarted, {
        procedure: compiled.procedure,
        kind: "mutation",
        protocol: detected.family,
        timestamp: Date.now(),
      });
    }

    const def = compiled.definition as ConnectUnaryMethodDefinition;
    const work = composeInterceptors(compiled.chain, ctx, async () => def.handler(input, ctx));
    this.trackActive(controller, work);

    try {
      const output = await work;
      const msgBytes = encodeConnectMessage(output, detected, def.output);
      const durationMs = Math.max(0, performance.now() - startedAt);
      if (this.host.events) {
        this.#emitEvent(RPC_EVENTS.CallCompleted, {
          procedure: compiled.procedure,
          kind: "mutation",
          protocol: detected.family,
          durationMs,
          timestamp: Date.now(),
        });
      }
      if (this.host.observers.length > 0) {
        this.notifyObservers({
          procedure: compiled.procedure,
          kind: "mutation",
          protocol: detected.family,
          outcome: "success",
          durationMs,
        });
      }

      responseHeaders.set("content-type", detected.responseContentType);

      if (detected.family === "grpc-web") {
        const dataFrame = encodeEnvelopeFrame(0x00, msgBytes);
        const trailerFrame = encodeGrpcWebTrailerFrame();
        const combined = new Uint8Array(dataFrame.byteLength + trailerFrame.byteLength);
        combined.set(dataFrame, 0);
        combined.set(trailerFrame, dataFrame.byteLength);
        const wireOut = detected.base64 ? encodeBase64Bytes(combined) : combined;
        return new Response(wireOut as Bun.BodyInit, { status: 200, headers: responseHeaders });
      }

      if (detected.streaming) {
        const dataFrame = encodeEnvelopeFrame(0x00, msgBytes);
        const endFrame = encodeConnectEndStreamFrame();
        const combined = new Uint8Array(dataFrame.byteLength + endFrame.byteLength);
        combined.set(dataFrame, 0);
        combined.set(endFrame, dataFrame.byteLength);
        return new Response(combined as Bun.BodyInit, { status: 200, headers: responseHeaders });
      }

      return new Response(msgBytes as Bun.BodyInit, { status: 200, headers: responseHeaders });
    } catch (error) {
      const normalized = normalizeRpcError(error, {
        exposeInternalMessage: this.host.exposeInternalErrors,
      });
      const durationMs = Math.max(0, performance.now() - startedAt);
      if (this.host.events) {
        this.#emitEvent(RPC_EVENTS.CallFailed, {
          procedure: compiled.procedure,
          kind: "mutation",
          protocol: detected.family,
          durationMs,
          rpcCode: normalized.rpcCode,
          timestamp: Date.now(),
        });
      }
      if (this.host.observers.length > 0) {
        this.notifyObservers({
          procedure: compiled.procedure,
          kind: "mutation",
          protocol: detected.family,
          outcome: "error",
          durationMs,
          rpcCode: normalized.rpcCode,
          error: normalized,
        });
      }
      if (normalized.httpStatus >= 500) {
        try {
          this.host.logger?.error(`Connect RPC "${compiled.procedure}" failed.`, error, {
            event: RPC_EVENTS.CallFailed,
            procedure: compiled.procedure,
            protocol: detected.family,
            rpcCode: normalized.rpcCode,
            durationMs,
          });
        } catch {
          // 日志属于纯旁路，绝不影响主流程错误响应
        }
      }
      return protocolErrorResponse(detected, normalized, responseHeaders);
    } finally {
      cleanupSignal();
      if (ownedScope) await ownedScope.dispose().catch(() => undefined);
    }
  }

  async executeConnectStream(
    compiled: CompiledConnectMethod,
    input: unknown,
    detected: DetectedConnectProtocol,
    request: Request,
    getExternalSignal: (() => AbortSignal | undefined) | undefined,
    httpContext: unknown,
  ): Promise<Response> {
    const responseHeaders = new Headers();
    const controller = new AbortController();
    const cleanupSignal = bindAbort(controller, getExternalSignal?.() ?? request.signal, 0);
    let ownedScope: ScopeContext | undefined;
    const startedAt = performance.now();

    const ctx = this.#createCallContext({
      procedure: compiled.procedure,
      kind: "stream",
      protocol: detected.family,
      request,
      headers: request.headers,
      responseHeaders,
      signal: controller.signal,
      meta: compiled.definition.meta ?? Object.freeze({}),
      httpContext,
      getScope: () => {
        if (!ownedScope) {
          if (!this.host.moduleRef) {
            throw new RpcConfigurationError("No @sunxjs/core ModuleRef attached to ConnectServer.");
          }
          ownedScope = this.host.moduleRef.createScope("request");
        }
        return ownedScope;
      },
    });

    if (this.host.events) {
      this.#emitEvent(RPC_EVENTS.StreamStarted, {
        procedure: compiled.procedure,
        protocol: detected.family,
        timestamp: Date.now(),
      });
    }

    const def = compiled.definition as ConnectServerStreamMethodDefinition;
    let source: AsyncIterable<unknown> | Iterable<unknown>;
    try {
      source = await composeInterceptors(compiled.chain, ctx, async () => def.handler(input, ctx));
    } catch (error) {
      cleanupSignal();
      if (ownedScope) await ownedScope.dispose().catch(() => undefined);
      const normalized = normalizeRpcError(error, {
        exposeInternalMessage: this.host.exposeInternalErrors,
      });
      if (normalized.httpStatus >= 500) {
        try {
          this.host.logger?.error(`Connect RPC stream "${compiled.procedure}" failed.`, error, {
            event: RPC_EVENTS.StreamFailed,
            procedure: compiled.procedure,
            protocol: detected.family,
            rpcCode: normalized.rpcCode,
            durationMs: Math.max(0, performance.now() - startedAt),
          });
        } catch {
          // 日志属于纯旁路，绝不影响主流程错误响应
        }
      }
      return protocolErrorResponse(detected, normalized, responseHeaders);
    }

    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    this.trackActive(controller, donePromise);

    let chunks = 0;
    let settled = false;

    const finalize = async (error?: unknown): Promise<void> => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      const durationMs = Math.max(0, performance.now() - startedAt);
      if (error) {
        const normalized = normalizeRpcError(error, {
          exposeInternalMessage: this.host.exposeInternalErrors,
        });
        if (this.host.events) {
          this.#emitEvent(RPC_EVENTS.StreamFailed, {
            procedure: compiled.procedure,
            protocol: detected.family,
            chunks,
            durationMs,
            rpcCode: normalized.rpcCode,
            timestamp: Date.now(),
          });
        }
        if (this.host.observers.length > 0) {
          this.notifyObservers({
            procedure: compiled.procedure,
            kind: "stream",
            protocol: detected.family,
            outcome: "error",
            durationMs,
            chunks,
            rpcCode: normalized.rpcCode,
            error: normalized,
          });
        }
      } else {
        if (this.host.events) {
          this.#emitEvent(RPC_EVENTS.StreamCompleted, {
            procedure: compiled.procedure,
            protocol: detected.family,
            chunks,
            durationMs,
            timestamp: Date.now(),
          });
        }
        if (this.host.observers.length > 0) {
          this.notifyObservers({
            procedure: compiled.procedure,
            kind: "stream",
            protocol: detected.family,
            outcome: "success",
            durationMs,
            chunks,
          });
        }
      }
      if (ownedScope) await ownedScope.dispose().catch(() => undefined);
      resolveDone();
    };

    const encodeWire = (frame: Uint8Array): Uint8Array =>
      detected.base64 ? encodeBase64Bytes(frame) : frame;

    const body = createBackpressuredReadableStream({
      source,
      signal: ctx.signal,
      transform: (value) => {
        const msgBytes = encodeConnectMessage(value, detected, def.output);
        return encodeWire(encodeEnvelopeFrame(0x00, msgBytes));
      },
      onChunkEnqueued: () => {
        chunks++;
      },
      onComplete: (sc) => {
        sc.enqueue(
          encodeWire(
            detected.family === "grpc-web"
              ? encodeGrpcWebTrailerFrame()
              : encodeConnectEndStreamFrame(),
          ),
        );
      },
      onError: (error, sc) => {
        const normalized = normalizeRpcError(error, {
          exposeInternalMessage: this.host.exposeInternalErrors,
        });
        try {
          sc.enqueue(
            encodeWire(
              detected.family === "grpc-web"
                ? encodeGrpcWebTrailerFrame(normalized.rpcCode, normalized.message)
                : encodeConnectEndStreamFrame(normalized),
            ),
          );
          sc.close();
        } catch {
          // 客户端已断开
        }
      },
      onCancelAbort: () => {
        if (!controller.signal.aborted) {
          controller.abort(new RpcError(RPC_CODES.Canceled, "Client canceled Connect stream."));
        }
      },
      onFinalize: finalize,
    });

    responseHeaders.set("content-type", detected.responseContentType);
    responseHeaders.set("cache-control", "no-cache, no-transform");
    return new Response(body, { status: 200, headers: responseHeaders });
  }

  #createCallContext(args: {
    readonly procedure: string;
    readonly kind: "mutation" | "stream";
    readonly protocol: "connect" | "grpc-web";
    readonly request: Request;
    readonly headers: Headers;
    readonly responseHeaders: Headers;
    readonly signal: AbortSignal;
    readonly meta: RpcProcedureMeta;
    readonly httpContext?: unknown;
    readonly getScope: () => ScopeContext;
  }): RpcCallContext {
    return createRpcCallContext(args);
  }

  trackActive(controller: AbortController, work: Promise<unknown>): void {
    trackActive(this.host.activeControllers, this.host.activeWork, controller, work);
  }

  #emitEvent<K extends keyof RpcEventPayloadMap>(event: K, payload: RpcEventPayloadMap[K]): void {
    emitRpcEvent(this.host.events, event, payload);
  }

  notifyObservers(observation: RpcObservation): void {
    notifyRpcObservers(this.host.observers, observation);
  }
}
