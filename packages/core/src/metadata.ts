// @sunxjs/transform-ignore
import { errorMessage } from "./internal/error.ts";
import { DEPENDENCIES_METADATA, type ProviderDependency } from "./contracts.ts";
import { DependencyMetadataError } from "./error.ts";
import { isEmptyDecoratorDependencies, NO_DECORATOR_DEPENDENCIES } from "./injectable.ts";
import { isOptionalDependency, isToken } from "./token.ts";
import { isProvablyZeroArgClass, requiredConstructorArity } from "./container/constructor.ts";
import { isArray, isFunc, isNumber, isString } from "./internal/is.ts";

/**
 * 读取当前类自身的 v1 元数据，按参数索引而非描述符的遍历顺序排列依赖（支持普通 Token 与可选依赖）。
 * 父类的签名不能替代子类的签名；严格可证的无参类（含使用 `inject()` 的基类与派生类）允许省略 `@Injectable()`。
 * @throws {DependencyMetadataError} 元数据缺失、求值失败、索引不合法或参数无法映射为运行时 Token 时抛出。
 */
export function readClassDependencies(
  type: Function,
  moduleName: string,
): readonly ProviderDependency[] {
  const owner = `class "${type.name || "<anonymous class>"}" in module "${moduleName}"`;
  const fail = (message: string, cause?: unknown) =>
    new DependencyMetadataError(`${owner}: ${message}`, { cause });

  // 显式静态声明（含 `static get inject()` getter，便于规避 ESM TDZ）优先于 Transform 注入的元数据；不需要 preload。
  const injectDescriptor = Object.getOwnPropertyDescriptor(type, "inject");
  if (injectDescriptor !== undefined) {
    let declared: unknown;
    try {
      declared = injectDescriptor.get ? injectDescriptor.get.call(type) : injectDescriptor.value;
    } catch (cause) {
      const detail = errorMessage(cause);
      throw fail(`Could not read static inject: ${detail}`, cause);
    }
    // 空装饰器是标记，不覆盖 Transform 的签名；用户手写的空 static inject 仍需完整校验。
    if (
      declared !== undefined &&
      !(isEmptyDecoratorDependencies(declared) && Object.hasOwn(type, DEPENDENCIES_METADATA))
    ) {
      if (!isArray(declared)) throw fail("static inject must be an array of runtime tokens.");
      if (declared.length < requiredConstructorArity(type))
        throw fail("static inject is missing required constructor parameters.");
      const dependencies: ProviderDependency[] = new Array(declared.length);
      // 显式按索引遍历，避免 `forEach` 跳过稀疏数组空洞（如 `[Repo, , Logger]`）。
      for (let index = 0; index < declared.length; index++) {
        const entry = declared[index];
        if (!Object.hasOwn(declared, index) || (!isToken(entry) && !isOptionalDependency(entry))) {
          throw fail(`static inject contains an invalid token at index ${index}.`);
        }
        dependencies[index] = entry;
      }
      return Object.freeze(dependencies);
    }
  }

  const read: unknown = Object.getOwnPropertyDescriptor(type, DEPENDENCIES_METADATA)?.value;
  if (!isFunc(read)) {
    if (isProvablyZeroArgClass(type)) {
      return NO_DECORATOR_DEPENDENCIES;
    }
    throw fail(
      "No own constructor metadata. Enable @sunxjs/transform/preload (including for tests), transform the package at build time, declare `static inject = [...]` / use @Injectable, or use a Factory Provider with explicit inject tokens.",
    );
  }

  let metadata: unknown;
  try {
    metadata = read.call(type);
  } catch (cause) {
    const detail = errorMessage(cause);
    throw fail(`Could not evaluate constructor dependency metadata: ${detail}`, cause);
  }
  if (
    !metadata ||
    typeof metadata !== "object" ||
    !("version" in metadata) ||
    metadata.version !== 1
  ) {
    throw fail("Unsupported constructor metadata version (expected version 1).");
  }
  if (!("dependencies" in metadata) || !isArray(metadata.dependencies))
    throw fail("Expected a dependencies array.");
  const entries: readonly unknown[] = metadata.dependencies;
  if (entries.length < requiredConstructorArity(type))
    throw fail("Metadata is missing required constructor parameters.");
  const dependencies: ProviderDependency[] = new Array(entries.length);
  for (const item of entries) {
    // 逐项校验参数索引合法且不重复（利用稀疏数组 `Object.hasOwn(dependencies, item.index)` 实现 O(1) 去重）。
    if (
      !item ||
      typeof item !== "object" ||
      !("index" in item) ||
      !isNumber(item.index) ||
      !Number.isInteger(item.index) ||
      item.index < 0 ||
      item.index >= entries.length ||
      Object.hasOwn(dependencies, item.index)
    ) {
      throw fail("Invalid, missing or duplicate constructor parameter index.");
    }
    if (
      "kind" in item &&
      item.kind === "unresolved" &&
      "typeName" in item &&
      isString(item.typeName) &&
      "reason" in item &&
      isString(item.reason)
    ) {
      throw fail(
        `Cannot resolve parameter ${item.index} (${item.typeName}): ${item.reason}. Declare static inject, @Injectable(...), or use an explicit Factory Provider.`,
      );
    }
    if (!("kind" in item) || item.kind !== "token" || !("token" in item) || !isToken(item.token)) {
      throw fail(`Invalid dependency descriptor at parameter ${item.index}.`);
    }
    const isOptional = "optional" in item && item.optional === true;
    dependencies[item.index] = isOptional ? { token: item.token, optional: true } : item.token;
  }
  return dependencies;
}
