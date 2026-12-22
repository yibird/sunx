export interface PrismaCheckOptions {
  /** 可选自定义探测函数（省略时自动执行 `SELECT 1 AS ok`）。 */
  readonly ping?: (client: unknown) => Promise<void>;
  /** 覆盖 `raw.sql` 探测使用的 codecId（默认 SQLite 用 `"sqlite/integer@1"`，Postgres 用 `"pg/int4@1"`）。 */
  readonly codecId?: string;
}

interface RawQueryableClient {
  readonly contract?: { readonly target?: string };
  readonly raw?: {
    readonly sql?: (
      strings: TemplateStringsArray,
      ...values: unknown[]
    ) => {
      returnsRow(spec: Record<string, string>): { build(): unknown };
    };
  };
  query?(plan: unknown): { toArray?(): Promise<unknown[]> } & AsyncIterable<unknown>;
  connect?(): Promise<unknown>;
}

const SELECT_ONE_STRINGS = Object.assign(["SELECT 1 AS ok"], {
  raw: ["SELECT 1 AS ok"],
}) as TemplateStringsArray;

export async function pingPrismaClient(
  client: unknown,
  options: PrismaCheckOptions = {},
): Promise<void> {
  if (options.ping) {
    await options.ping(client);
    return;
  }
  const c = client as RawQueryableClient;
  if (!c || typeof c !== "object") {
    throw new Error("Unsupported Prisma client for health check.");
  }
  if (typeof c.raw?.sql === "function" && typeof c.query === "function") {
    const codecId =
      options.codecId ?? (c.contract?.target === "sqlite" ? "sqlite/integer@1" : "pg/int4@1");
    const plan = c.raw.sql(SELECT_ONE_STRINGS).returnsRow({ ok: codecId }).build();
    const result = c.query(plan);
    if (typeof result?.toArray === "function") {
      await result.toArray();
      return;
    }
    if (result && Symbol.asyncIterator in result) {
      for await (const _row of result) {
        break;
      }
      return;
    }
    await result;
    return;
  }
  if (typeof c.connect === "function") {
    await c.connect();
    return;
  }
  throw new Error("Prisma client does not expose raw.sql + query() or connect() for health check.");
}

/**
 * 创建与 `@sunxjs/http-health` `health({ checks: { prisma: prismaCheck(client) } })` 兼容的健康检查函数。
 */
export function prismaCheck(client: object, options?: PrismaCheckOptions): () => Promise<void> {
  return () => pingPrismaClient(client, options);
}
