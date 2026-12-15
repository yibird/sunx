import { SetMetadata } from "@sunxjs/http";
import {
  API_DOC_CLASS,
  API_DOC_METHOD,
  API_HIDDEN,
  API_RESPONSE_CLASS,
  API_RESPONSE_METHOD,
  API_SECURITY_CLASS,
  API_SECURITY_METHOD,
  OPENAPI_DOCS,
  type ApiDocMeta,
  type ApiResponseMeta,
  type ApiResponsesMeta,
} from "./metadata.ts";
import type { SecurityRequirement } from "./types.ts";

type DecoratorTarget = ClassDecoratorContext | ClassMethodDecoratorContext;

/**
 * 内部叠放元数据缓存（按类/方法目标隔离）：
 * TC39 装饰器自底向上应用，借助 WeakMap 读取同一目标上已写入的自有元数据并合并，
 * 使多个 `@ApiDoc` 或 `@ApiResponse` 叠放时不会互相覆盖（外层/上方装饰器优先）。
 */
const docClassStore = new WeakMap<object, ApiDocMeta>();
const docMethodStore = new WeakMap<object, ApiDocMeta>();
const responseClassStore = new WeakMap<object, ApiResponsesMeta>();
const responseMethodStore = new WeakMap<object, ApiResponsesMeta>();

const isPlainObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** 按键浅合并，跳过新对象中值为 undefined 的键以免误清空已有字段。 */
const mergeRecords = <T extends object>(existing: T | undefined, incoming: T): T => {
  if (!isPlainObject(incoming)) return existing ?? incoming;
  if (existing === undefined) return incoming;
  const merged: Record<string, unknown> = { ...(existing as Record<string, unknown>) };
  for (const [key, value] of Object.entries(incoming)) {
    if (value !== undefined) merged[key] = value;
  }
  return merged as T;
};

/** 类级与方法级按字段合并，同一目标上叠放多个 `@ApiDoc` 也会按字段合并；只写入元数据，不影响运行时。 */
export function ApiDoc(meta: ApiDocMeta) {
  return <T>(target: T, context: DecoratorTarget): T => {
    const isClass = context.kind === "class";
    const store = isClass ? docClassStore : docMethodStore;
    const key = isClass ? API_DOC_CLASS : API_DOC_METHOD;
    const ref = target as unknown as object;
    const merged = mergeRecords(store.get(ref), meta);
    store.set(ref, merged);
    return SetMetadata(key, merged)(target, context);
  };
}

/** 真实路由保留在 HTTP 表中，但不进入生成的文档。 */
export function ApiHidden() {
  return <T>(target: T, context: DecoratorTarget): T =>
    SetMetadata(API_HIDDEN, true)(target, context);
}

/**
 * 响应模型只用于文档；键为状态码，类级与方法级以及同一目标上叠放的多个 `@ApiResponse` 均按状态码合并。
 * 支持对象映射形式 `@ApiResponse({ 200: { schema } })` 与单状态简写 `@ApiResponse(200, { schema })`。
 */
export function ApiResponse(
  responses: ApiResponsesMeta,
): <T>(target: T, context: DecoratorTarget) => T;
export function ApiResponse(
  status: number | string,
  meta: ApiResponseMeta,
): <T>(target: T, context: DecoratorTarget) => T;
export function ApiResponse(
  responsesOrStatus: ApiResponsesMeta | number | string,
  meta?: ApiResponseMeta,
) {
  const responses: ApiResponsesMeta =
    typeof responsesOrStatus === "number" || typeof responsesOrStatus === "string"
      ? { [String(responsesOrStatus)]: meta ?? {} }
      : responsesOrStatus;
  return <T>(target: T, context: DecoratorTarget): T => {
    const isClass = context.kind === "class";
    const store = isClass ? responseClassStore : responseMethodStore;
    const key = isClass ? API_RESPONSE_CLASS : API_RESPONSE_METHOD;
    const ref = target as unknown as object;
    const merged = mergeRecords(store.get(ref), responses);
    store.set(ref, merged);
    return SetMetadata(key, merged)(target, context);
  };
}

/**
 * 文档安全要求：
 * - `@ApiSecurity({ bearer: [] })` 声明 OR 选项之一；
 * - `@ApiSecurity()` 显式声明无认证，输出 `security: []`；
 * - 不写表示继承文档默认。
 */
export function ApiSecurity(...requirements: readonly SecurityRequirement[]) {
  const value = Object.freeze(
    requirements.map((requirement) =>
      Object.freeze(
        Object.fromEntries(
          Object.entries(requirement).map(([name, scopes]) => [name, Object.freeze([...scopes])]),
        ),
      ),
    ),
  );
  return <T>(target: T, context: DecoratorTarget): T =>
    SetMetadata(context.kind === "class" ? API_SECURITY_CLASS : API_SECURITY_METHOD, value)(
      target,
      context,
    );
}

/** 包内部使用：标记文档路由，供全站中间件识别。 */
export function OpenApiDocs() {
  return <T>(target: T, context: DecoratorTarget): T =>
    SetMetadata(OPENAPI_DOCS, true)(target, context);
}
