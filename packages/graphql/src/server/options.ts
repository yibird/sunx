import type { ModuleInput } from "@sunxjs/core";
import type { GraphQLSchema, ValidationRule } from "graphql";
import type { GraphQLContext } from "../context.ts";
import {
  GraphQLConfigurationError,
  type GraphQLErrorMapper,
  type GraphQLFormatErrorFn,
} from "../errors.ts";
import type { GraphiQLOptions } from "../http-transport.ts";
import type {
  ConcreteConstructor,
  GraphQLGuardInput,
  GraphQLInterceptorInput,
  TypeConstructor,
} from "../metadata/types.ts";
import type { SchemaFirstResolversMap } from "../schema-builder/index.ts";

export interface GraphQLHttpContextLike {
  readonly request: Request;
  readonly path?: string;
  user?: unknown;
  readonly state?: unknown;
}

export interface GraphQLHttpMiddleware {
  readonly pathPrefix?: string;
  handle(ctx: GraphQLHttpContextLike, next: () => Promise<Response>): Promise<Response>;
}

export interface GraphQLServerOptions {
  /** HTTP 端点路径，默认 `"/graphql"`（同时匹配尾斜杠 `"/graphql/"`）。 */
  readonly path?: string;
  /** 是否注册为受控全局模块，默认 `false`。 */
  readonly global?: boolean;
  /** 是否允许 `@sunxjs/http` 自动挂载 `GraphQLMiddleware`（默认 `true`）。 */
  readonly autoMount?: boolean;
  /** Schema-First：SDL 字符串或字符串数组。 */
  readonly typeDefs?: string | readonly string[];
  /** Schema-First：SDL 文件 Glob 列表（使用 `Bun.Glob`）。 */
  readonly typePaths?: readonly string[];
  /** Schema-First：plain resolvers / scalar / `__resolveType` 映射。 */
  readonly resolvers?: SchemaFirstResolversMap;
  /** 显式注册的 `@Resolver()` 类（省略时自动从全应用模块图发现）。 */
  readonly resolverClasses?: readonly ConcreteConstructor[];
  /** Code-First：启动期输出 SDL 到文件（`true` 输出到 `schema.gql`，仅内容变化时写入）。 */
  readonly autoSchemaFile?: boolean | string;
  /** 按字母序排列类型与字段。 */
  readonly sortSchema?: boolean;
  /** 显式纳入 Schema 的孤立对象类型。 */
  readonly orphanedTypes?: readonly TypeConstructor[];
  /** 在校验前变换已构建的 Schema。 */
  readonly transformSchema?: (schema: GraphQLSchema) => GraphQLSchema;
  /** 是否开启 GraphiQL IDE（默认非 production 开启）。 */
  readonly graphiql?: boolean | GraphiQLOptions;
  /** 是否允许自省查询（默认非 production 开启）。 */
  readonly introspection?: boolean;
  /** 操作最大嵌套深度。 */
  readonly maxDepth?: number;
  /** 操作最大复杂度。 */
  readonly maxComplexity?: number;
  /** 附加 graphql-js 校验规则。 */
  readonly validationRules?: readonly ValidationRule[];
  /** POST 请求体与 WS 消息最大字节数（默认 `"1mb"`）。 */
  readonly maxBodySize?: number | string;
  /** 单份文档最大 token 数（默认 `10000`）。 */
  readonly maxTokens?: number;
  /** LRU 文档缓存容量（默认 `1000`；`0` 关闭）。 */
  readonly documentCacheSize?: number;
  /** 是否屏蔽非预期错误详情（默认 production 开启）。 */
  readonly maskErrors?: boolean;
  /** 自定义错误映射函数（在掩码前运行）。 */
  readonly errorMapper?: GraphQLErrorMapper;
  /** 未处理错误回调。 */
  readonly onUnhandledError?: (error: unknown) => void;
  /** 最终错误格式化钩子。 */
  readonly formatError?: GraphQLFormatErrorFn;
  /** 全局 Resolver 守卫。 */
  readonly guards?: readonly GraphQLGuardInput[];
  /** 全局 Resolver 拦截器。 */
  readonly interceptors?: readonly GraphQLInterceptorInput[];
  /** 为每次操作扩展自定义 `context` 属性。 */
  readonly context?: (
    base: GraphQLContext,
  ) => Record<string, unknown> | Promise<Record<string, unknown>>;
  /** WebSocket `connection_init` 鉴权钩子。 */
  readonly onWsConnect?: (
    connectionParams: Readonly<Record<string, unknown>> | undefined,
    req: Request | undefined,
  ) => boolean | Record<string, unknown> | Promise<boolean | Record<string, unknown>>;
  /** 可选附加导入模块。 */
  readonly imports?: readonly ModuleInput[];
}

export function normalizePath(path?: string): string {
  const raw = (path ?? "/graphql").trim();
  if (!raw.startsWith("/")) {
    throw new GraphQLConfigurationError(`GraphQL path must start with "/", received "${raw}".`);
  }
  if (raw.length > 1 && raw.endsWith("/")) return raw.slice(0, -1);
  return raw;
}

/** 急切校验 `resolvers` 选项：明确拒绝误传 `@Resolver()` 类数组或非对象。 */
export function assertValidResolversOption(resolvers: unknown): void {
  if (resolvers === undefined) return;
  if (Array.isArray(resolvers) || typeof resolvers === "function") {
    throw new GraphQLConfigurationError(
      'GraphQLModule "resolvers" expects a Schema-First resolver map object, not resolver classes. @Resolver() classes are auto-discovered from module providers, or pass them via "resolverClasses".',
    );
  }
  if (typeof resolvers !== "object" || resolvers === null) {
    throw new GraphQLConfigurationError(
      'GraphQLModule "resolvers" must be a plain Schema-First resolver map object.',
    );
  }
}
