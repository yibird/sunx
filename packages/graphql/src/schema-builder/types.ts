import type { GraphQLScalarType, GraphQLSchema } from "graphql";
import { GraphQLConfigurationError } from "../errors.ts";
import type {
  GraphQLGuardInput,
  GraphQLInterceptorInput,
  TypeConstructor,
} from "../metadata/types.ts";

/** Schema-First 模式下按类型名索引的 Resolver 映射表。 */
export interface SchemaFirstResolversMap {
  readonly [typeName: string]:
    | GraphQLScalarType
    | {
        readonly __resolveType?: (
          value: any,
          context: any,
          info: any,
        ) => string | null | undefined | Promise<string | null | undefined>;
        readonly __isTypeOf?: (value: any, context: any, info: any) => boolean | Promise<boolean>;
        readonly [fieldName: string]: unknown;
      };
}

/** `buildGraphQLSchema()` 构建选项（同时覆盖 Code-First 与 Schema-First）。 */
export interface SchemaBuildOptions {
  readonly mode: "code-first" | "schema-first";
  readonly typeDefs?: string | readonly string[];
  readonly typePaths?: readonly string[];
  readonly resolvers?: SchemaFirstResolversMap;
  readonly resolverInstances: readonly { readonly ctor: Function; readonly instance: object }[];
  readonly autoSchemaFile?: boolean | string;
  readonly sortSchema?: boolean;
  readonly orphanedTypes?: readonly TypeConstructor[];
  readonly transformSchema?: (schema: GraphQLSchema) => GraphQLSchema;
  readonly globalGuards?: readonly GraphQLGuardInput[];
  readonly globalInterceptors?: readonly GraphQLInterceptorInput[];
  readonly resolveProvider?: (ctor: Function) => unknown;
  readonly logger?: { warn(msg: string, ctx?: Record<string, unknown>): void };
}

/** 校验并加载当前应用的 `graphql` 包（支持 16.8.1+ 与 17.x）。 */
export async function loadGraphQL(logger?: {
  warn(msg: string, ctx?: Record<string, unknown>): void;
}): Promise<typeof import("graphql")> {
  let gql: typeof import("graphql");
  try {
    gql = await import("graphql");
  } catch (cause) {
    throw new GraphQLConfigurationError(
      'Peer dependency "graphql" is not installed. Run `bun add graphql`.',
      { cause },
    );
  }
  const versionInfo = (gql as { versionInfo?: { major: number; minor: number; patch: number } })
    .versionInfo;
  if (versionInfo) {
    if (versionInfo.major !== 16 && versionInfo.major !== 17) {
      throw new GraphQLConfigurationError(
        `Unsupported graphql-js version ${versionInfo.major}.${versionInfo.minor}.${versionInfo.patch}. Expected 16.x (>=16.8.1) or 17.x.`,
      );
    }
    if (
      versionInfo.major === 16 &&
      (versionInfo.minor < 8 || (versionInfo.minor === 8 && versionInfo.patch < 1))
    ) {
      logger?.warn(
        `graphql-js ${versionInfo.major}.${versionInfo.minor}.${versionInfo.patch} is older than 16.8.1 (CVE-2023-26144). Upgrade to >=16.8.1 or 17.x.`,
        { event: "graphql.version.warning" },
      );
    }
  }
  return gql;
}
