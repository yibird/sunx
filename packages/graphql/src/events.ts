/**
 * `@sunxjs/graphql` 发布的 `@sunxjs/core` `EventBus` 稳定事件名常量。
 * 遵循 `<domain>.<subject>.<action>` 规范；所有负载均为冻结普通对象。
 */
export const GRAPHQL_EVENTS = Object.freeze({
  SchemaBuilt: "graphql.schema.built",
  OperationStarted: "graphql.operation.started",
  OperationCompleted: "graphql.operation.completed",
  OperationFailed: "graphql.operation.failed",
  SubscriptionStarted: "graphql.subscription.started",
  SubscriptionCompleted: "graphql.subscription.completed",
} as const);

export type GraphQLEventName = (typeof GRAPHQL_EVENTS)[keyof typeof GRAPHQL_EVENTS];

export interface GraphQLSchemaBuiltEvent {
  readonly mode: "code-first" | "schema-first";
  readonly path: string;
  readonly typeCount: number;
  readonly resolverCount: number;
  readonly durationMs: number;
  readonly timestamp: number;
}

export interface GraphQLOperationStartedEvent {
  readonly operationName: string | undefined;
  readonly operationType: "query" | "mutation" | "subscription" | "unknown";
  readonly transport: "http" | "sse" | "ws" | "internal";
  readonly cached: boolean;
  readonly timestamp: number;
}

export interface GraphQLOperationCompletedEvent {
  readonly operationName: string | undefined;
  readonly operationType: "query" | "mutation" | "subscription" | "unknown";
  readonly transport: "http" | "sse" | "ws" | "internal";
  readonly durationMs: number;
  readonly errorCount: number;
  readonly cached: boolean;
  readonly timestamp: number;
}

export interface GraphQLOperationFailedEvent {
  readonly operationName: string | undefined;
  readonly operationType: "query" | "mutation" | "subscription" | "unknown";
  readonly transport: "http" | "sse" | "ws" | "internal";
  readonly durationMs: number;
  readonly reason: string;
  readonly timestamp: number;
}

export interface GraphQLSubscriptionStartedEvent {
  readonly operationName: string | undefined;
  readonly transport: "sse" | "ws" | "internal";
  readonly timestamp: number;
}

export interface GraphQLSubscriptionCompletedEvent {
  readonly operationName: string | undefined;
  readonly transport: "sse" | "ws" | "internal";
  readonly durationMs: number;
  readonly eventCount: number;
  readonly timestamp: number;
}

export interface GraphQLEventPayloadMap {
  readonly [GRAPHQL_EVENTS.SchemaBuilt]: GraphQLSchemaBuiltEvent;
  readonly [GRAPHQL_EVENTS.OperationStarted]: GraphQLOperationStartedEvent;
  readonly [GRAPHQL_EVENTS.OperationCompleted]: GraphQLOperationCompletedEvent;
  readonly [GRAPHQL_EVENTS.OperationFailed]: GraphQLOperationFailedEvent;
  readonly [GRAPHQL_EVENTS.SubscriptionStarted]: GraphQLSubscriptionStartedEvent;
  readonly [GRAPHQL_EVENTS.SubscriptionCompleted]: GraphQLSubscriptionCompletedEvent;
}
