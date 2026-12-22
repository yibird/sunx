import { addFieldMetadata, collectInheritedFields } from "./metadata/registry.ts";
import { type FieldMetadata, type NullableOption, type TypeConstructor } from "./metadata/types.ts";

const initializedCtors = new WeakSet<Function>();

/**
 * 确保类实例化的 `@Field` / `@HideField` addInitializer 已被触发，以便收集其 TC39 Stage 3 字段元数据。
 * 对抽象类跳过实例化，仅读取已有原型链元数据。
 */
export function ensureClassFieldsInitialized(ctor: Function): Map<string, FieldMetadata> {
  if (!initializedCtors.has(ctor)) {
    initializedCtors.add(ctor);
    try {
      // 尝试无参实例化以触发 TC39 Stage 3 ClassFieldDecoratorContext.addInitializer
      const C = ctor as new () => object;
      void new C();
    } catch {
      /* 抽象类或带必填构造参数的类忽略 */
    }
  }
  return collectInheritedFields(ctor);
}

function makeNullable(nullable?: NullableOption): NullableOption {
  if (nullable === "items" || nullable === "itemsAndList") return "itemsAndList";
  return true;
}

/** 将基类的全部字段变为可选（nullable）。 */
export function PartialType<T extends TypeConstructor>(
  base: T,
): new () => Partial<InstanceType<T>> {
  class PartialClass {}
  const fields = ensureClassFieldsInitialized(base);
  for (const [, field] of fields) {
    addFieldMetadata(PartialClass, {
      ...field,
      nullable: makeNullable(field.nullable),
    });
  }
  return PartialClass as unknown as new () => Partial<InstanceType<T>>;
}

/** 仅保留指定键的字段。 */
export function PickType<T extends TypeConstructor, K extends keyof InstanceType<T>>(
  base: T,
  keys: readonly K[],
): new () => Pick<InstanceType<T>, K> {
  class PickClass {}
  const wanted = new Set<PropertyKey>(keys);
  const fields = ensureClassFieldsInitialized(base);
  for (const [propKey, field] of fields) {
    if (wanted.has(propKey)) {
      addFieldMetadata(PickClass, { ...field });
    }
  }
  return PickClass as unknown as new () => Pick<InstanceType<T>, K>;
}

/** 排除指定键的字段。 */
export function OmitType<T extends TypeConstructor, K extends keyof InstanceType<T>>(
  base: T,
  keys: readonly K[],
): new () => Omit<InstanceType<T>, K> {
  class OmitClass {}
  const excluded = new Set<PropertyKey>(keys);
  const fields = ensureClassFieldsInitialized(base);
  for (const [propKey, field] of fields) {
    if (!excluded.has(propKey)) {
      addFieldMetadata(OmitClass, { ...field });
    }
  }
  return OmitClass as unknown as new () => Omit<InstanceType<T>, K>;
}

/** 合并两个类的字段（后者同名覆盖前者）。 */
export function IntersectionType<A extends TypeConstructor, B extends TypeConstructor>(
  classA: A,
  classB: B,
): new () => InstanceType<A> & InstanceType<B> {
  class IntersectionClass {}
  const fieldsA = ensureClassFieldsInitialized(classA);
  const fieldsB = ensureClassFieldsInitialized(classB);
  for (const [, field] of fieldsA) {
    addFieldMetadata(IntersectionClass, { ...field });
  }
  for (const [, field] of fieldsB) {
    addFieldMetadata(IntersectionClass, { ...field });
  }
  return IntersectionClass as unknown as new () => InstanceType<A> & InstanceType<B>;
}
