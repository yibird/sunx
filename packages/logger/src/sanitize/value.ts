import { setProp } from "../internal.ts";
import { serializeError } from "../serializers.ts";
import { ANCESTOR_STACK, ANCESTOR_STACK_LINEAR_LIMIT } from "./mask.ts";
import type { compileMask } from "./compile-mask.ts";

export function createValueWalker(
  mask: ReturnType<typeof compileMask>,
  limits: { maxDepth: number; maxKeys: number; maxStringLength: number; maxArrayLength: number },
) {
  const { maxDepth, maxKeys, maxStringLength, maxArrayLength } = limits;
  const { hasMaskRules, isSimpleMask, replacement, isFieldMasked, shouldMask, applyMask } = mask;
  const truncateString = (value: string): string => {
    if (value.length <= maxStringLength) return value;
    return `${value.slice(0, maxStringLength)}...[truncated]`;
  };

  const sanitizePlainObject = (
    obj: Record<string, unknown>,
    depth: number,
    pathSegments: string[] | undefined,
    lowerPathSegments: string[] | undefined,
    stackBase: number,
    ancestors: WeakSet<object> | undefined,
  ): Record<string, unknown> => {
    let out: Record<string, unknown> | undefined;
    let count = 0;
    let totalKeys = 0;
    for (const key in obj) {
      if (!Object.hasOwn(obj, key)) continue;
      totalKeys++;
      if (count >= maxKeys) {
        if (out === undefined) {
          out = {};
          for (const prevKey in obj) {
            if (!Object.hasOwn(obj, prevKey)) continue;
            if (prevKey === key) break;
            setProp(out, prevKey, obj[prevKey]);
          }
        }
        continue;
      }
      count++;
      let rawVal: unknown;
      try {
        rawVal = obj[key];
      } catch (error) {
        rawVal = `[Unreadable: ${error instanceof Error ? error.message : String(error)}]`;
        if (out === undefined) {
          out = {};
          for (const prevKey in obj) {
            if (!Object.hasOwn(obj, prevKey)) continue;
            if (prevKey === key) break;
            setProp(out, prevKey, obj[prevKey]);
          }
        }
      }
      if (rawVal === undefined) {
        if (out === undefined) {
          out = {};
          for (const prevKey in obj) {
            if (!Object.hasOwn(obj, prevKey)) continue;
            if (prevKey === key) break;
            setProp(out, prevKey, obj[prevKey]);
          }
        }
        continue;
      }

      let sanitized: unknown;
      if (isSimpleMask) {
        if (hasMaskRules && isFieldMasked(key)) {
          sanitized = replacement;
        } else if (rawVal === null) {
          sanitized = null;
        } else {
          const t = typeof rawVal;
          if (t === "string") {
            sanitized =
              (rawVal as string).length <= maxStringLength
                ? rawVal
                : truncateString(rawVal as string);
          } else if (t === "number") {
            sanitized = Number.isFinite(rawVal as number) ? rawVal : String(rawVal);
          } else if (t === "boolean") {
            sanitized = rawVal;
          } else {
            sanitized = walk(rawVal, depth + 1, undefined, undefined, stackBase, ancestors);
          }
        }
      } else {
        if (pathSegments !== undefined) pathSegments.push(key);
        if (lowerPathSegments !== undefined) lowerPathSegments.push(key.toLowerCase());
        sanitized = shouldMask(key, lowerPathSegments)
          ? applyMask(rawVal, pathSegments, key)
          : walk(rawVal, depth + 1, pathSegments, lowerPathSegments, stackBase, ancestors);
        if (pathSegments !== undefined) pathSegments.pop();
        if (lowerPathSegments !== undefined) lowerPathSegments.pop();
      }

      if (out === undefined && (!Object.is(sanitized, rawVal) || key === "__proto__")) {
        out = {};
        for (const prevKey in obj) {
          if (!Object.hasOwn(obj, prevKey)) continue;
          if (prevKey === key) break;
          setProp(out, prevKey, obj[prevKey]);
        }
      }
      if (out !== undefined) {
        setProp(out, key, sanitized);
      }
    }
    if (out === undefined) return obj;
    if (totalKeys > maxKeys) {
      out["...truncatedKeys"] = totalKeys - maxKeys;
    }
    return out;
  };

  const walk = (
    value: unknown,
    depth: number,
    pathSegments: string[] | undefined,
    lowerPathSegments: string[] | undefined,
    stackBase: number,
    ancestors: WeakSet<object> | undefined,
  ): unknown => {
    if (value === null || value === undefined) return value;

    const valueType = typeof value;
    if (valueType === "string") {
      return (value as string).length <= maxStringLength ? value : truncateString(value as string);
    }
    if (valueType === "number") {
      return Number.isFinite(value as number) ? value : String(value);
    }
    if (valueType === "boolean") return value;
    if (valueType === "bigint") return (value as bigint).toString();
    if (valueType === "symbol") return (value as symbol).toString();
    if (valueType === "function") {
      const fnName = (value as { name?: string }).name;
      return fnName ? `[Function: ${fnName}]` : "[Function]";
    }

    const obj = value as object;
    const proto = Object.getPrototypeOf(obj);
    const isPlain = proto === Object.prototype || proto === null;
    const isFastArray = !isPlain && proto === Array.prototype;

    // 仅在非普通对象、非普通数组时才执行特殊内置类型探测（跳过 10+ 次 instanceof 检查）。
    if (!isPlain && !isFastArray) {
      if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
      }
      if (value instanceof RegExp) {
        return value.toString();
      }
      if (value instanceof URL) {
        return truncateString(value.href);
      }
      if (value instanceof Uint8Array) {
        return `[Binary ${value.byteLength} bytes]`;
      }
      if (ArrayBuffer.isView(value)) {
        return `[Binary ${value.byteLength} bytes]`;
      }
      if (value instanceof ArrayBuffer) {
        return `[Binary ${value.byteLength} bytes]`;
      }
      if (value instanceof Error) {
        const serialized = serializeError(value);
        return walk(serialized, depth, pathSegments, lowerPathSegments, stackBase, ancestors);
      }
    }

    // 祖先循环引用检测：浅层使用基址隔离的数组栈，达到阈值再升级为 WeakSet。
    const stackDepth = ANCESTOR_STACK.length - stackBase;
    if (ancestors !== undefined) {
      if (ancestors.has(obj)) return "[Circular]";
    } else {
      for (let k = stackBase; k < ANCESTOR_STACK.length; k++) {
        if (ANCESTOR_STACK[k] === obj) return "[Circular]";
      }
    }
    if (depth >= maxDepth) {
      return "[MaxDepth]";
    }

    let activeAncestors = ancestors;
    let pushedToStack = false;
    if (activeAncestors === undefined && stackDepth < ANCESTOR_STACK_LINEAR_LIMIT) {
      ANCESTOR_STACK.push(obj);
      pushedToStack = true;
    } else {
      if (activeAncestors === undefined) {
        activeAncestors = new WeakSet<object>();
        for (let k = stackBase; k < ANCESTOR_STACK.length; k++) {
          activeAncestors.add(ANCESTOR_STACK[k]!);
        }
      }
      activeAncestors.add(obj);
    }

    try {
      if (isPlain) {
        return sanitizePlainObject(
          obj as Record<string, unknown>,
          depth,
          pathSegments,
          lowerPathSegments,
          stackBase,
          activeAncestors,
        );
      }

      if (isFastArray || Array.isArray(value)) {
        const arr = value as unknown[];
        const limit = Math.min(arr.length, maxArrayLength);
        const overflows = arr.length > maxArrayLength;
        let out: unknown[] | undefined = overflows ? new Array<unknown>(limit) : undefined;
        for (let i = 0; i < limit; i++) {
          const item = arr[i];
          let sanitized: unknown;
          if (pathSegments !== undefined || lowerPathSegments !== undefined) {
            const seg = String(i);
            if (pathSegments !== undefined) pathSegments.push(seg);
            if (lowerPathSegments !== undefined) lowerPathSegments.push(seg);
            sanitized = walk(
              item,
              depth + 1,
              pathSegments,
              lowerPathSegments,
              stackBase,
              activeAncestors,
            );
            if (pathSegments !== undefined) pathSegments.pop();
            if (lowerPathSegments !== undefined) lowerPathSegments.pop();
          } else {
            sanitized = walk(item, depth + 1, undefined, undefined, stackBase, activeAncestors);
          }
          if (out === undefined && !Object.is(sanitized, item)) {
            out = new Array<unknown>(limit);
            for (let j = 0; j < i; j++) out[j] = arr[j];
          }
          if (out !== undefined) out[i] = sanitized;
        }
        if (out === undefined) return arr;
        if (overflows) {
          out.push(`...(+${arr.length - maxArrayLength} more)`);
        }
        return out;
      }

      if (value instanceof Set) {
        const result: unknown[] = [];
        let count = 0;
        for (const item of value) {
          if (count >= maxArrayLength) {
            result.push(`...(+${value.size - maxArrayLength} more)`);
            break;
          }
          if (pathSegments !== undefined || lowerPathSegments !== undefined) {
            const seg = String(count);
            if (pathSegments !== undefined) pathSegments.push(seg);
            if (lowerPathSegments !== undefined) lowerPathSegments.push(seg);
            result.push(
              walk(item, depth + 1, pathSegments, lowerPathSegments, stackBase, activeAncestors),
            );
            if (pathSegments !== undefined) pathSegments.pop();
            if (lowerPathSegments !== undefined) lowerPathSegments.pop();
          } else {
            result.push(walk(item, depth + 1, undefined, undefined, stackBase, activeAncestors));
          }
          count++;
        }
        return result;
      }

      if (value instanceof Map) {
        const out: Record<string, unknown> = {};
        let count = 0;
        for (const [mapKey, mapValue] of value.entries()) {
          if (count >= maxKeys) {
            out["...truncatedKeys"] = value.size - maxKeys;
            break;
          }
          const keyStr = String(mapKey);
          if (pathSegments !== undefined) pathSegments.push(keyStr);
          if (lowerPathSegments !== undefined) lowerPathSegments.push(keyStr.toLowerCase());
          const sanitized = shouldMask(keyStr, lowerPathSegments)
            ? applyMask(mapValue, pathSegments, keyStr)
            : walk(
                mapValue,
                depth + 1,
                pathSegments,
                lowerPathSegments,
                stackBase,
                activeAncestors,
              );
          if (pathSegments !== undefined) pathSegments.pop();
          if (lowerPathSegments !== undefined) lowerPathSegments.pop();
          setProp(out, keyStr, sanitized);
          count++;
        }
        return out;
      }

      // 类实例：始终投影为普通对象并安全读取可枚举自有属性。
      const keys = Object.keys(obj);
      const limit = Math.min(keys.length, maxKeys);
      const overflows = keys.length > maxKeys;
      const out: Record<string, unknown> = {};
      for (let i = 0; i < limit; i++) {
        const key = keys[i]!;
        let rawVal: unknown;
        try {
          rawVal = (obj as Record<string, unknown>)[key];
        } catch (error) {
          rawVal = `[Unreadable: ${error instanceof Error ? error.message : String(error)}]`;
        }
        if (rawVal === undefined) continue;
        if (pathSegments !== undefined) pathSegments.push(key);
        if (lowerPathSegments !== undefined) lowerPathSegments.push(key.toLowerCase());
        const sanitized = shouldMask(key, lowerPathSegments)
          ? applyMask(rawVal, pathSegments, key)
          : walk(rawVal, depth + 1, pathSegments, lowerPathSegments, stackBase, activeAncestors);
        if (pathSegments !== undefined) pathSegments.pop();
        if (lowerPathSegments !== undefined) lowerPathSegments.pop();
        setProp(out, key, sanitized);
      }
      if (overflows) {
        out["...truncatedKeys"] = keys.length - maxKeys;
      }
      return out;
    } finally {
      if (pushedToStack) {
        ANCESTOR_STACK.pop();
      } else if (activeAncestors !== undefined) {
        activeAncestors.delete(obj);
      }
    }
  };

  return { walk, truncateString };
}
