import type { GraphQLSchema } from "graphql";
import { GraphQLConfigurationError } from "../errors.ts";

/**
 * 暴露已构建的 `GraphQLSchema` 供测试、CLI 打印 SDL 或外部集成使用。
 */
export class GraphQLSchemaHost {
  #schema: GraphQLSchema | undefined;
  #graphql: typeof import("graphql") | undefined;

  /** @internal */
  attach(graphql: typeof import("graphql"), schema: GraphQLSchema): void {
    this.#graphql = graphql;
    this.#schema = schema;
  }

  get isReady(): boolean {
    return this.#schema !== undefined;
  }

  /** 获取已构建的 `GraphQLSchema`；在应用 bootstrap 完成前读取会抛错。 */
  get schema(): GraphQLSchema {
    if (!this.#schema) {
      throw new GraphQLConfigurationError(
        "GraphQLSchemaHost.schema is not available before application bootstrap completes (call await app.init()).",
      );
    }
    return this.#schema;
  }

  /** 返回当前 Schema 的 SDL 字符串。 */
  printSchema(): string {
    if (!this.#graphql || !this.#schema) {
      throw new GraphQLConfigurationError(
        "GraphQLSchemaHost.printSchema() is not available before application bootstrap completes.",
      );
    }
    return this.#graphql.printSchema(this.#schema);
  }
}
