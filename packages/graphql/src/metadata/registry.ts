import type { GraphQLScalarType } from "graphql";
import type {
  ClassTypeMetadata,
  FieldMetadata,
  ParamDescriptor,
  ResolverMethodMetadata,
  ResolverClassMetadata,
  EnumMetadata,
  UnionToken,
  ResolverEnhancers,
} from "./types.ts";

// ---------------------------------------------------------------------------
// WeakMap-backed Metadata Registries (Zero reflect-metadata)
// ---------------------------------------------------------------------------

const classTypes = new WeakMap<Function, ClassTypeMetadata>();
const classFields = new WeakMap<Function, Map<string, FieldMetadata>>();
const hiddenFields = new WeakMap<Function, Set<string>>();
const resolverClasses = new WeakMap<Function, ResolverClassMetadata>();
const resolverMethods = new WeakMap<Function, ResolverMethodMetadata[]>();
const classEnhancers = new WeakMap<Function, ResolverEnhancers>();
const methodEnhancers = new WeakMap<Function, Map<string, ResolverEnhancers>>();
const enumRegistry = new WeakMap<object, EnumMetadata>();
const unionRegistry = new WeakMap<object, UnionToken>();
const scalarTypeRegistry = new WeakSet<object>();

// Decorator staging maps (method decorators run before or in reverse order)
const pendingParamsByProto = new WeakMap<object, Map<string, ParamDescriptor[]>>();
const pendingMethodsByProto = new WeakMap<object, Map<string, ResolverMethodMetadata>>();
const pendingFieldsByProto = new WeakMap<object, Map<string, FieldMetadata>>();
const pendingHiddenByProto = new WeakMap<object, Set<string>>();
const pendingMethodEnhancers = new WeakMap<object, Map<string, ResolverEnhancers>>();
const primaryInstanceByProto = new WeakMap<object, object>();

export function shouldRecordForInstance(proto: object, instance: object): boolean {
  const first = primaryInstanceByProto.get(proto);
  if (!first) {
    primaryInstanceByProto.set(proto, instance);
    return true;
  }
  return first === instance;
}

function getOrCreateMap<K extends object, V>(
  wm: WeakMap<K, Map<string, V>>,
  key: K,
): Map<string, V> {
  let map = wm.get(key);
  if (!map) {
    map = new Map();
    wm.set(key, map);
  }
  return map;
}

function getOrCreateEnhancers(
  container: Map<string, ResolverEnhancers>,
  key: string,
): ResolverEnhancers {
  let entry = container.get(key);
  if (!entry) {
    entry = { guards: [], interceptors: [], metadata: new Map() };
    container.set(key, entry);
  }
  return entry;
}

export function setClassTypeMetadata(ctor: Function, meta: ClassTypeMetadata): void {
  classTypes.set(ctor, meta);
  // Flush any pending field definitions staged by field initializers
  const staged = pendingFieldsByProto.get(ctor.prototype);
  if (staged) {
    const target = getOrCreateMap(classFields, ctor);
    for (const [k, v] of staged) {
      if (!target.has(k)) target.set(k, v);
    }
  }
  const hidden = pendingHiddenByProto.get(ctor.prototype);
  if (hidden) {
    let target = hiddenFields.get(ctor);
    if (!target) {
      target = new Set();
      hiddenFields.set(ctor, target);
    }
    for (const h of hidden) target.add(h);
  }
}

export function getClassTypeMetadata(ctor: Function): ClassTypeMetadata | undefined {
  return classTypes.get(ctor);
}

export function addFieldMetadata(ctorOrProto: Function, field: FieldMetadata): void {
  const target = getOrCreateMap(classFields, ctorOrProto);
  target.set(field.propertyKey, field);
}

export function stageFieldMetadata(proto: object, field: FieldMetadata): void {
  const target = getOrCreateMap(pendingFieldsByProto, proto);
  target.set(field.propertyKey, field);
}

export function stageHiddenField(proto: object, propertyKey: string): void {
  let set = pendingHiddenByProto.get(proto);
  if (!set) {
    set = new Set();
    pendingHiddenByProto.set(proto, set);
  }
  set.add(propertyKey);
}

export function getOwnClassFields(ctor: Function): Map<string, FieldMetadata> {
  return classFields.get(ctor) ?? new Map();
}

export function getHiddenFields(ctor: Function): Set<string> {
  return hiddenFields.get(ctor) ?? new Set();
}

/** 沿原型链收集字段（子类字段覆盖父类；`@HideField()` 移除对应字段）。 */
export function collectInheritedFields(ctor: Function): Map<string, FieldMetadata> {
  const chain: Function[] = [];
  let cur: Function | null = ctor;
  while (cur && cur !== Function.prototype && cur !== Object) {
    chain.push(cur);
    cur = Object.getPrototypeOf(cur) as Function | null;
  }
  const result = new Map<string, FieldMetadata>();
  const hidden = new Set<string>();
  for (let i = chain.length - 1; i >= 0; i--) {
    const cls = chain[i]!;
    const ownHidden = hiddenFields.get(cls);
    if (ownHidden) {
      for (const key of ownHidden) hidden.add(key);
    }
    const stagedHidden = cls.prototype
      ? pendingHiddenByProto.get(cls.prototype as object)
      : undefined;
    if (stagedHidden) {
      for (const key of stagedHidden) hidden.add(key);
    }
    const ownFields = classFields.get(cls);
    if (ownFields) {
      for (const [key, field] of ownFields) {
        hidden.delete(key);
        result.set(key, field);
      }
    }
    const stagedFields = cls.prototype
      ? pendingFieldsByProto.get(cls.prototype as object)
      : undefined;
    if (stagedFields) {
      for (const [key, field] of stagedFields) {
        hidden.delete(key);
        result.set(key, field);
      }
    }
  }
  for (const key of hidden) {
    result.delete(key);
  }
  return result;
}

export function setResolverClassMetadata(ctor: Function, meta: ResolverClassMetadata): void {
  resolverClasses.set(ctor, meta);
  const proto = ctor.prototype as object | undefined;
  if (!proto) return;

  const stagedMethods = pendingMethodsByProto.get(proto);
  if (stagedMethods) {
    const list: ResolverMethodMetadata[] = [];
    for (const [name, methodMeta] of stagedMethods) {
      const stagedParams = pendingParamsByProto.get(proto)?.get(name) ?? [];
      // TC39 装饰器自底向上执行：逆转以恢复从上到下的参数声明顺序
      list.push({ ...methodMeta, params: [...stagedParams].reverse() });
    }
    resolverMethods.set(ctor, list);
  }

  const stagedEnh = pendingMethodEnhancers.get(proto);
  if (stagedEnh) {
    const dest = getOrCreateMap(methodEnhancers, ctor);
    for (const [name, enh] of stagedEnh) {
      const existing = getOrCreateEnhancers(dest, name);
      existing.guards.push(...[...enh.guards].reverse());
      existing.interceptors.push(...[...enh.interceptors].reverse());
      for (const [k, v] of enh.metadata) existing.metadata.set(k, v);
    }
  }
}

export function getResolverClassMetadata(ctor: Function): ResolverClassMetadata | undefined {
  return resolverClasses.get(ctor);
}

export function getResolverMethods(ctor: Function): readonly ResolverMethodMetadata[] {
  const cached = resolverMethods.get(ctor);
  if (cached && cached.length > 0) return cached;
  const proto = ctor.prototype as object | undefined;
  if (!proto) return [];
  const stagedMethods = pendingMethodsByProto.get(proto);
  if (!stagedMethods || stagedMethods.size === 0) return [];
  const list: ResolverMethodMetadata[] = [];
  for (const [name, methodMeta] of stagedMethods) {
    const stagedParams = pendingParamsByProto.get(proto)?.get(name) ?? [];
    // TC39 装饰器自底向上执行：逆转以恢复从上到下的参数声明顺序
    list.push({ ...methodMeta, params: [...stagedParams].reverse() });
  }
  resolverMethods.set(ctor, list);
  return list;
}

export function stageResolverParam(
  proto: object,
  methodName: string,
  param: ParamDescriptor,
): void {
  const map = getOrCreateMap(pendingParamsByProto, proto);
  let list = map.get(methodName);
  if (!list) {
    list = [];
    map.set(methodName, list);
  }
  list.push(param);
}

export function stageResolverMethod(proto: object, meta: ResolverMethodMetadata): void {
  const map = getOrCreateMap(pendingMethodsByProto, proto);
  map.set(meta.methodName, meta);
}

export function addClassEnhancer(ctor: Function, update: (enh: ResolverEnhancers) => void): void {
  let entry = classEnhancers.get(ctor);
  if (!entry) {
    entry = { guards: [], interceptors: [], metadata: new Map() };
    classEnhancers.set(ctor, entry);
  }

  update(entry);
}

export function stageMethodEnhancer(
  proto: object,
  methodName: string,
  update: (enh: ResolverEnhancers) => void,
): void {
  const map = getOrCreateMap(pendingMethodEnhancers, proto);
  const entry = getOrCreateEnhancers(map, methodName);
  update(entry);
}

export function getClassEnhancers(ctor: Function): ResolverEnhancers | undefined {
  return classEnhancers.get(ctor);
}

export function getMethodEnhancers(
  ctor: Function,
  methodName: string,
): ResolverEnhancers | undefined {
  const existing = methodEnhancers.get(ctor)?.get(methodName);
  if (existing) return existing;
  const proto = ctor.prototype as object | undefined;
  if (!proto) return undefined;
  const staged = pendingMethodEnhancers.get(proto)?.get(methodName);
  if (!staged) return undefined;
  const normalized: ResolverEnhancers = {
    guards: [...staged.guards].reverse(),
    interceptors: [...staged.interceptors].reverse(),
    metadata: new Map(staged.metadata),
  };
  const dest = getOrCreateMap(methodEnhancers, ctor);
  dest.set(methodName, normalized);
  return normalized;
}

export function registerEnumMeta(enumObj: object, meta: EnumMetadata): void {
  enumRegistry.set(enumObj, meta);
}

export function getEnumMeta(value: unknown): EnumMetadata | undefined {
  if (!value || typeof value !== "object") return undefined;
  return enumRegistry.get(value);
}

export function registerUnionToken(token: UnionToken): void {
  unionRegistry.set(token, token);
}

export function isUnionToken(value: unknown): value is UnionToken {
  return Boolean(value && typeof value === "object" && unionRegistry.has(value));
}

export function isGraphQLScalarTypeLike(value: unknown): value is GraphQLScalarType {
  if (!value || typeof value !== "object") return false;
  if (scalarTypeRegistry.has(value)) return true;
  const c = value as {
    readonly name?: unknown;
    readonly serialize?: unknown;
    readonly parseValue?: unknown;
    readonly parseLiteral?: unknown;
  };
  return (
    typeof c.name === "string" &&
    typeof c.serialize === "function" &&
    typeof c.parseValue === "function" &&
    typeof c.parseLiteral === "function"
  );
}
