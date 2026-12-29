// @sunxjs/transform-ignore
import { ConfigError } from "../error.ts";
import { isArray } from "../internal/is.ts";
import { assertNoCircularConfigValue } from "./merge.ts";

/**
 * 当中间路径段允许为 `null` 或 `undefined` 时，运行时 `readPath()` 统一返回 `undefined`；
 * 该辅助类型将 `null | undefined` 精确映射为 `undefined`（避免将实际返回 `undefined` 的路径误标为 `null`）。
 */
type UndefinedIfNullish<V> = Extract<V, null | undefined> extends never ? never : undefined;

/** 强类型配置类构造器（`Config` 本身或其派生类 `class AppConfig extends Config<AppConfigValues> {}`）。 */
export type ConfigConstructor<
  T extends object = Record<string, unknown>,
  C extends Config<T> = Config<T>,
> = new (values: T) => C;

const MAX_PATH_CACHE = 512;
const PATH_SEGMENTS = new Map<string, readonly string[]>();

function splitPathCached(path: string): readonly string[] {
  const cached = PATH_SEGMENTS.get(path);
  if (cached !== undefined) return cached;
  const segments = path.split(".");
  if (PATH_SEGMENTS.size >= MAX_PATH_CACHE) {
    // 超过上限时淘汰最先插入项，避免动态配置键导致缓存无限增长。
    const oldest = PATH_SEGMENTS.keys().next().value;
    if (oldest !== undefined) PATH_SEGMENTS.delete(oldest);
  }
  PATH_SEGMENTS.set(path, segments);
  return segments;
}

/**
 * 读取配置路径：
 * - 优先匹配顶层自有键（覆盖单段键快路径及字面量含点顶层键如 `"a.b"`）；
 * - 否则按 `"."` 逐段检查自有属性，绝不沿原型链查找（免疫原型污染）。
 */
function readPath(values: object, path: string): unknown {
  if (Object.hasOwn(values, path)) {
    return (values as Record<string, unknown>)[path];
  }
  if (path.indexOf(".") === -1) return undefined;
  let current: unknown = values;
  const segments = splitPathCached(path);
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    if (current === null || typeof current !== "object" || !Object.hasOwn(current, segment)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/**
 * 强类型、可直接作为 DI Token 注入的只读应用配置容器。
 *
 * 推荐结合 Schema 与派生类使用，使类型信息在构造函数注入与 `forRootAsync({ inject })` 中完整保留：
 * ```ts
 * export class AppConfig extends Config<AppConfigValues> {}
 * ```
 *
 * 读取方式：
 * - `config.values.http.timeout` — 直接属性访问（任意嵌套深度，完整 IDE 自动补全）；
 * - `config.get("http.timeout")` — 1~5 段编译期校验路径（非法路径直接报 TS 错误）；
 * - `config.getOrThrow("redis.url")` — 校验值非 `null`/`undefined` 并收窄返回类型，缺失时抛出 `ConfigError`；
 * - `config.select((v) => v.a.b.c.d.e.f)` / `config.selectOrThrow(...)` — 任意深度选择器读取。
 *
 * 注意：路径重载按深度显式展开而非递归条件类型，以避免破坏 `Config<T>` 的类型方差导致 `app.get(Config)` 推导失败。
 */
export class Config<T extends object = Record<string, unknown>> {
  /**
   * 完整的只读配置对象视图，适合直接属性访问、解构或读取超过 5 层的深层嵌套字段。
   * 注意：`new Config(values)` 保留调用方传入的同一对象引用（不执行运行期深冻结），
   * 调用方传入后应将其视为只读快照；由 `loadConfig()` 加载的普通对象与数组已深度克隆以隔离原始模块导出。
   */
  readonly values: T;

  constructor(values: T) {
    if (typeof values !== "object" || values === null || isArray(values)) {
      throw new ConfigError("Config values must be a non-null plain object.");
    }
    assertNoCircularConfigValue(values);
    this.values = values;
  }

  /**
   * 按顶层键或 1~5 段点分路径读取配置值；路径与返回类型均在编译期按 `T` 校验。
   * 任意中间段为 `null`/`undefined` 时安全返回 `undefined` 且反映在返回类型中。
   */
  get<K extends keyof T>(key: K): T[K];
  get<A extends Extract<keyof T, string>, B extends Extract<keyof NonNullable<T[A]>, string>>(
    path: `${A}.${B}`,
  ): NonNullable<T[A]>[B] | UndefinedIfNullish<T[A]>;
  get<
    A extends Extract<keyof T, string>,
    B extends Extract<keyof NonNullable<T[A]>, string>,
    C extends Extract<keyof NonNullable<NonNullable<T[A]>[B]>, string>,
  >(
    path: `${A}.${B}.${C}`,
  ):
    | NonNullable<NonNullable<T[A]>[B]>[C]
    | UndefinedIfNullish<T[A]>
    | UndefinedIfNullish<NonNullable<T[A]>[B]>;
  get<
    A extends Extract<keyof T, string>,
    B extends Extract<keyof NonNullable<T[A]>, string>,
    C extends Extract<keyof NonNullable<NonNullable<T[A]>[B]>, string>,
    D extends Extract<keyof NonNullable<NonNullable<NonNullable<T[A]>[B]>[C]>, string>,
  >(
    path: `${A}.${B}.${C}.${D}`,
  ):
    | NonNullable<NonNullable<NonNullable<T[A]>[B]>[C]>[D]
    | UndefinedIfNullish<T[A]>
    | UndefinedIfNullish<NonNullable<T[A]>[B]>
    | UndefinedIfNullish<NonNullable<NonNullable<T[A]>[B]>[C]>;
  get<
    A extends Extract<keyof T, string>,
    B extends Extract<keyof NonNullable<T[A]>, string>,
    C extends Extract<keyof NonNullable<NonNullable<T[A]>[B]>, string>,
    D extends Extract<keyof NonNullable<NonNullable<NonNullable<T[A]>[B]>[C]>, string>,
    E extends Extract<
      keyof NonNullable<NonNullable<NonNullable<NonNullable<T[A]>[B]>[C]>[D]>,
      string
    >,
  >(
    path: `${A}.${B}.${C}.${D}.${E}`,
  ):
    | NonNullable<NonNullable<NonNullable<NonNullable<T[A]>[B]>[C]>[D]>[E]
    | UndefinedIfNullish<T[A]>
    | UndefinedIfNullish<NonNullable<T[A]>[B]>
    | UndefinedIfNullish<NonNullable<NonNullable<T[A]>[B]>[C]>
    | UndefinedIfNullish<NonNullable<NonNullable<NonNullable<T[A]>[B]>[C]>[D]>;
  get(path: string): unknown {
    return readPath(this.values, path);
  }

  /**
   * 读取必填配置值并收窄为 `NonNullable`；仅当解析值为 `undefined` 或 `null` 时抛出 `ConfigError`（保留 `false`、`0`、`""`）。
   */
  getOrThrow<K extends keyof T>(key: K): NonNullable<T[K]>;
  getOrThrow<
    A extends Extract<keyof T, string>,
    B extends Extract<keyof NonNullable<T[A]>, string>,
  >(path: `${A}.${B}`): NonNullable<NonNullable<T[A]>[B]>;
  getOrThrow<
    A extends Extract<keyof T, string>,
    B extends Extract<keyof NonNullable<T[A]>, string>,
    C extends Extract<keyof NonNullable<NonNullable<T[A]>[B]>, string>,
  >(path: `${A}.${B}.${C}`): NonNullable<NonNullable<NonNullable<T[A]>[B]>[C]>;
  getOrThrow<
    A extends Extract<keyof T, string>,
    B extends Extract<keyof NonNullable<T[A]>, string>,
    C extends Extract<keyof NonNullable<NonNullable<T[A]>[B]>, string>,
    D extends Extract<keyof NonNullable<NonNullable<NonNullable<T[A]>[B]>[C]>, string>,
  >(path: `${A}.${B}.${C}.${D}`): NonNullable<NonNullable<NonNullable<NonNullable<T[A]>[B]>[C]>[D]>;
  getOrThrow<
    A extends Extract<keyof T, string>,
    B extends Extract<keyof NonNullable<T[A]>, string>,
    C extends Extract<keyof NonNullable<NonNullable<T[A]>[B]>, string>,
    D extends Extract<keyof NonNullable<NonNullable<NonNullable<T[A]>[B]>[C]>, string>,
    E extends Extract<
      keyof NonNullable<NonNullable<NonNullable<NonNullable<T[A]>[B]>[C]>[D]>,
      string
    >,
  >(
    path: `${A}.${B}.${C}.${D}.${E}`,
  ): NonNullable<NonNullable<NonNullable<NonNullable<NonNullable<T[A]>[B]>[C]>[D]>[E]>;
  getOrThrow(path: string): unknown {
    const value = readPath(this.values, path);
    if (value === undefined || value === null) {
      throw new ConfigError(`Missing configuration key "${path}".`);
    }
    return value;
  }

  /** 使用强类型选择器从 `values` 读取任意深度配置值。 */
  select<R>(selector: (values: T) => R): R {
    return selector(this.values);
  }

  /** 使用强类型选择器读取必填配置值；仅在返回 `undefined` 或 `null` 时抛出 `ConfigError`。 */
  selectOrThrow<R>(selector: (values: T) => R, label = "<selector>"): NonNullable<R> {
    const value = selector(this.values);
    if (value === undefined || value === null) {
      throw new ConfigError(`Missing configuration value "${label}".`);
    }
    return value as NonNullable<R>;
  }
}
