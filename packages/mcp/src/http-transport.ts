// @sunxjs/transform-ignore
import { json, SseStream, type HttpContext } from "@sunxjs/http";
import { McpDefinitionError, McpErrorCode } from "./errors.ts";
import { handleMcpPayload, type McpProtocolHost } from "./protocol.ts";
import type { JsonRpcResponse } from "./types.ts";

const DEFAULT_MAX_SESSIONS = 1_000;
const DEFAULT_SESSION_TTL_MS = 30 * 60_000;

export interface McpSessionTrackerOptions {
  /** Maximum concurrent tracked sessions (LRU eviction when exceeded). Default: `1_000`. */
  readonly maxSessions?: number;
  /** Idle session TTL in milliseconds (`0` disables expiration). Default: `1_800_000` (30 min). */
  readonly sessionTtlMs?: number;
  /** Clock source in milliseconds. Default: `Date.now`. */
  readonly now?: () => number;
  /** Callback invoked whenever a session is removed (delete, expiration, LRU eviction, or close). */
  readonly onRemove?: (sessionId: string, record: McpSessionRecord) => void;
}

export type McpHttpHandlerOptions = Pick<
  McpSessionTrackerOptions,
  "maxSessions" | "sessionTtlMs" | "now"
>;

export interface McpSessionRecord {
  readonly id: string;
  readonly createdAt: number;
  readonly lastAccessedAt: number;
  readonly streams: ReadonlySet<SseStream>;
  readonly stream?: SseStream;
}

interface InternalSessionEntry {
  readonly id: string;
  readonly createdAt: number;
  lastAccessedAt: number;
  readonly streamSet: Set<SseStream>;
  readonly streamCleanups: Map<SseStream, () => void>;
  readonly record: McpSessionRecord;
}

export function validateMcpSessionOptions(options?: McpSessionTrackerOptions): {
  readonly maxSessions: number;
  readonly sessionTtlMs: number;
  readonly now: () => number;
  readonly onRemove: ((sessionId: string, record: McpSessionRecord) => void) | undefined;
} {
  const maxSessions = options?.maxSessions ?? DEFAULT_MAX_SESSIONS;
  if (!Number.isInteger(maxSessions) || maxSessions < 1) {
    throw new McpDefinitionError("McpSessionTracker maxSessions must be a positive integer.");
  }
  const sessionTtlMs = options?.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  if (typeof sessionTtlMs !== "number" || !Number.isFinite(sessionTtlMs) || sessionTtlMs < 0) {
    throw new McpDefinitionError(
      "McpSessionTracker sessionTtlMs must be a non-negative finite number.",
    );
  }
  const now = options?.now ?? Date.now;
  if (typeof now !== "function") {
    throw new McpDefinitionError("McpSessionTracker now must be a function.");
  }
  const onRemove = options?.onRemove;
  if (onRemove !== undefined && typeof onRemove !== "function") {
    throw new McpDefinitionError("McpSessionTracker onRemove must be a function.");
  }
  return { maxSessions, sessionTtlMs, now, onRemove };
}

export class McpSessionTracker {
  readonly #sessions = new Map<string, InternalSessionEntry>();
  readonly #maxSessions: number;
  readonly #sessionTtlMs: number;
  readonly #now: () => number;
  readonly #onRemove: ((sessionId: string, record: McpSessionRecord) => void) | undefined;

  constructor(options?: McpSessionTrackerOptions) {
    const validated = validateMcpSessionOptions(options);
    this.#maxSessions = validated.maxSessions;
    this.#sessionTtlMs = validated.sessionTtlMs;
    this.#now = validated.now;
    this.#onRemove = validated.onRemove;
  }

  #createEntry(id: string, now: number): InternalSessionEntry {
    const streamSet = new Set<SseStream>();
    const streamCleanups = new Map<SseStream, () => void>();
    const entry: InternalSessionEntry = {
      id,
      createdAt: now,
      lastAccessedAt: now,
      streamSet,
      streamCleanups,
      record: {
        id,
        createdAt: now,
        get lastAccessedAt(): number {
          return entry.lastAccessedAt;
        },
        streams: streamSet,
        get stream(): SseStream | undefined {
          const first = streamSet.values().next();
          return first.done ? undefined : first.value;
        },
      },
    };
    return entry;
  }

  #touch(entry: InternalSessionEntry, now: number): void {
    entry.lastAccessedAt = now;
    this.#sessions.delete(entry.id);
    this.#sessions.set(entry.id, entry);
  }

  #removeEntry(id: string, entry: InternalSessionEntry): void {
    this.#sessions.delete(id);
    const attached = Array.from(entry.streamCleanups.entries());
    entry.streamCleanups.clear();
    entry.streamSet.clear();
    for (const [stream, detach] of attached) {
      try {
        detach();
      } catch {
        // Disconnect cleanup errors must not block closing remaining streams.
      }
      try {
        stream.close();
      } catch {
        // Stream close errors must not block closing remaining streams.
      }
    }
    if (this.#onRemove) {
      try {
        this.#onRemove(id, entry.record);
      } catch {
        // Removal hook errors must not break session cleanup.
      }
    }
  }

  #pruneExpired(now: number): void {
    if (this.#sessionTtlMs === 0) return;
    for (const [id, entry] of this.#sessions) {
      if (now - entry.lastAccessedAt < this.#sessionTtlMs) {
        break;
      }
      this.#removeEntry(id, entry);
    }
  }

  ensure(existingId: string | null): McpSessionRecord {
    const now = this.#now();
    this.#pruneExpired(now);
    const normalized = existingId && existingId.trim().length > 0 ? existingId : null;
    if (normalized) {
      const existing = this.#sessions.get(normalized);
      if (existing) {
        this.#touch(existing, now);
        return existing.record;
      }
    }
    while (this.#sessions.size >= this.#maxSessions) {
      const oldest = this.#sessions.entries().next();
      if (oldest.done) break;
      this.#removeEntry(oldest.value[0], oldest.value[1]);
    }
    const id = normalized ?? crypto.randomUUID();
    const entry = this.#createEntry(id, now);
    this.#sessions.set(id, entry);
    return entry.record;
  }

  get(id: string | null): McpSessionRecord | undefined {
    const now = this.#now();
    this.#pruneExpired(now);
    if (!id) return undefined;
    const entry = this.#sessions.get(id);
    if (!entry) return undefined;
    this.#touch(entry, now);
    return entry.record;
  }

  has(id: string | null): boolean {
    const now = this.#now();
    this.#pruneExpired(now);
    return Boolean(id && this.#sessions.has(id));
  }

  attachStream(sessionId: string, stream: SseStream, onDisconnect?: () => void): () => void {
    const now = this.#now();
    this.#pruneExpired(now);
    const normalized = sessionId.trim().length > 0 ? sessionId : null;
    let entry = normalized ? this.#sessions.get(normalized) : undefined;
    if (!entry) {
      const ensured = this.ensure(normalized);
      entry = this.#sessions.get(ensured.id)!;
    } else {
      this.#touch(entry, now);
    }

    let detached = false;
    let offStreamClose: (() => void) | undefined;
    const detach = (): void => {
      if (detached) return;
      detached = true;
      entry.streamSet.delete(stream);
      entry.streamCleanups.delete(stream);
      const offClose = offStreamClose;
      offStreamClose = undefined;
      if (offClose) {
        try {
          offClose();
        } catch {
          // Ignore close-listener teardown errors.
        }
      }
      if (onDisconnect) {
        try {
          onDisconnect();
        } catch {
          // Ignore caller disconnect cleanup errors.
        }
      }
    };

    entry.streamSet.add(stream);
    entry.streamCleanups.set(stream, detach);
    offStreamClose = stream.onClose(detach);
    if (stream.closed) {
      detach();
    }
    return detach;
  }

  delete(id: string | null): boolean {
    this.#pruneExpired(this.#now());
    if (!id) return false;
    const entry = this.#sessions.get(id);
    if (!entry) return false;
    this.#removeEntry(id, entry);
    return true;
  }

  size(): number {
    this.#pruneExpired(this.#now());
    return this.#sessions.size;
  }

  close(): void {
    const entries = Array.from(this.#sessions.entries());
    for (const [id, entry] of entries) {
      this.#removeEntry(id, entry);
    }
  }
}

const DEDUP_TTL_MS = 60_000;
const DEDUP_MAX_ENTRIES = 512;

interface CompletedRpcEntry {
  readonly fingerprint: string;
  readonly response: JsonRpcResponse;
  readonly expiresAt: number;
}

interface InFlightRpcEntry {
  readonly fingerprint: string;
  readonly promise: Promise<JsonRpcResponse | JsonRpcResponse[] | null>;
}

interface SessionDedupState {
  active: boolean;
  readonly inFlight: Map<string, InFlightRpcEntry>;
  readonly completed: Map<string, CompletedRpcEntry>;
}

function extractToolCallDedupInfo(
  body: unknown,
): { readonly key: string; readonly fingerprint: string } | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const req = body as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
  if (
    req.jsonrpc !== "2.0" ||
    req.method !== "tools/call" ||
    (typeof req.id !== "string" && typeof req.id !== "number")
  ) {
    return undefined;
  }
  const key = `${typeof req.id}:${String(req.id)}`;
  const fingerprint = JSON.stringify(req.params ?? null);
  return { key, fingerprint };
}

export function createMcpHttpHandlers(host: McpProtocolHost, options?: McpHttpHandlerOptions) {
  const nowFn = options?.now ?? Date.now;
  // Bind in-flight and completed dedup state to the exact McpSessionRecord incarnation,
  // so delete/expiration/eviction detaches old work and late completions never pollute replacement records.
  const dedupByRecord = new Map<McpSessionRecord, SessionDedupState>();
  const completedOrder = new Map<
    CompletedRpcEntry,
    { readonly state: SessionDedupState; readonly key: string }
  >();

  const getOrCreateDedupState = (record: McpSessionRecord): SessionDedupState => {
    let state = dedupByRecord.get(record);
    if (state === undefined) {
      state = { active: true, inFlight: new Map(), completed: new Map() };
      dedupByRecord.set(record, state);
    }
    return state;
  };

  const deleteCompletedEntry = (
    state: SessionDedupState,
    key: string,
    entry: CompletedRpcEntry,
  ): void => {
    if (state.completed.get(key) === entry) {
      state.completed.delete(key);
    }
    completedOrder.delete(entry);
  };

  const pruneCompleted = (now: number): void => {
    for (const [entry, owner] of completedOrder) {
      if (entry.expiresAt <= now) {
        deleteCompletedEntry(owner.state, owner.key, entry);
      }
    }
    while (completedOrder.size >= DEDUP_MAX_ENTRIES) {
      const oldest = completedOrder.entries().next();
      if (oldest.done) break;
      const [entry, owner] = oldest.value;
      deleteCompletedEntry(owner.state, owner.key, entry);
    }
  };

  const releaseRecordDedup = (record: McpSessionRecord): void => {
    const state = dedupByRecord.get(record);
    if (state === undefined) return;
    state.active = false;
    dedupByRecord.delete(record);
    for (const entry of state.completed.values()) {
      completedOrder.delete(entry);
    }
    state.completed.clear();
    state.inFlight.clear();
  };

  const sessions = new McpSessionTracker({
    ...options,
    onRemove: (_sessionId, record) => {
      releaseRecordDedup(record);
    },
  });

  const close = (): void => {
    sessions.close();
    for (const record of Array.from(dedupByRecord.keys())) {
      releaseRecordDedup(record);
    }
    completedOrder.clear();
  };

  return {
    sessions,
    close,
    async post(ctx: HttpContext): Promise<Response> {
      let body: unknown;
      try {
        body = await ctx.request.json();
      } catch {
        return json(
          {
            jsonrpc: "2.0",
            id: null,
            error: { code: McpErrorCode.ParseError, message: "Invalid JSON payload." },
          },
          { status: 400 },
        );
      }

      const incomingSession = ctx.headers.get("mcp-session-id");
      const session = sessions.ensure(incomingSession);
      const hasExplicitSession = incomingSession !== null && incomingSession.trim().length > 0;
      const dedup = hasExplicitSession ? extractToolCallDedupInfo(body) : undefined;

      let response: JsonRpcResponse | JsonRpcResponse[] | null;
      if (dedup !== undefined) {
        const state = getOrCreateDedupState(session);
        const now = nowFn();
        const cached = state.completed.get(dedup.key);
        if (cached !== undefined) {
          if (cached.expiresAt > now && cached.fingerprint === dedup.fingerprint) {
            return json(cached.response, {
              status: 200,
              headers: { "mcp-session-id": session.id },
            });
          }
          if (cached.expiresAt <= now) {
            deleteCompletedEntry(state, dedup.key, cached);
          }
        }

        const pending = state.inFlight.get(dedup.key);
        if (pending !== undefined && pending.fingerprint === dedup.fingerprint) {
          response = await pending.promise;
        } else {
          const runPromise = handleMcpPayload(host, body, {
            signal: ctx.signal,
            sessionId: session.id,
            headers: ctx.headers,
          });
          state.inFlight.set(dedup.key, { fingerprint: dedup.fingerprint, promise: runPromise });
          try {
            response = await runPromise;
            if (
              state.active &&
              dedupByRecord.get(session) === state &&
              response !== null &&
              !Array.isArray(response) &&
              response.error === undefined
            ) {
              const completedAt = nowFn();
              pruneCompleted(completedAt);
              const prev = state.completed.get(dedup.key);
              if (prev !== undefined) {
                completedOrder.delete(prev);
              }
              const nextEntry: CompletedRpcEntry = {
                fingerprint: dedup.fingerprint,
                response,
                expiresAt: completedAt + DEDUP_TTL_MS,
              };
              state.completed.set(dedup.key, nextEntry);
              completedOrder.set(nextEntry, { state, key: dedup.key });
            }
          } finally {
            if (state.inFlight.get(dedup.key)?.promise === runPromise) {
              state.inFlight.delete(dedup.key);
            }
          }
        }
      } else {
        response = await handleMcpPayload(host, body, {
          signal: ctx.signal,
          sessionId: session.id,
          headers: ctx.headers,
        });
      }

      const headers = { "mcp-session-id": session.id };
      if (response === null) {
        return new Response(null, { status: 202, headers });
      }
      return json(response, { status: 200, headers });
    },
    get(ctx: HttpContext): Response {
      const incomingSession = ctx.headers.get("mcp-session-id");
      const session = sessions.ensure(incomingSession);
      const stream = new SseStream();
      const onAbort = (): void => {
        stream.close();
      };
      const offCtxAbort = ctx.onAbort(onAbort);
      const reqSignal = ctx.request.signal;
      if (reqSignal) {
        if (reqSignal.aborted) {
          stream.close();
        } else {
          reqSignal.addEventListener("abort", onAbort, { once: true });
        }
      }
      const off = (): void => {
        offCtxAbort();
        reqSignal?.removeEventListener("abort", onAbort);
      };
      sessions.attachStream(session.id, stream, off);
      stream.send({ event: "endpoint", data: JSON.stringify({ sessionId: session.id }) });
      return stream.toResponse({ "mcp-session-id": session.id });
    },
    del(ctx: HttpContext): Response {
      const incomingSession = ctx.headers.get("mcp-session-id");
      sessions.delete(incomingSession);
      return new Response(null, { status: 204 });
    },
  };
}
