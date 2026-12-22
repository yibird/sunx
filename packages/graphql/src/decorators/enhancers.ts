import { GraphQLSchemaError } from "../errors.ts";
import {
  addClassEnhancer,
  stageMethodEnhancer,
  shouldRecordForInstance,
} from "../metadata/registry.ts";
import type { GraphQLGuardInput, GraphQLInterceptorInput } from "../metadata/types.ts";

/** 在 Resolver 类或方法上绑定一个或多个守卫。 */
export function UseGuards(...guards: readonly GraphQLGuardInput[]) {
  return (_value: unknown, context: ClassDecoratorContext | ClassMethodDecoratorContext): void => {
    if (context.kind === "class") {
      addClassEnhancer(_value as Function, (enh) => {
        enh.guards.push(...guards);
      });
    } else if (context.kind === "method") {
      const methodName = String(context.name);
      context.addInitializer(function (this: unknown) {
        if (!this || typeof this !== "object") return;
        const proto = Object.getPrototypeOf(this) as object | null;
        if (proto && shouldRecordForInstance(proto, this)) {
          stageMethodEnhancer(proto, methodName, (enh) => {
            enh.guards.push(...guards);
          });
        }
      });
    } else {
      throw new GraphQLSchemaError("@UseGuards can only decorate a class or method.");
    }
  };
}

/** 在 Resolver 类或方法上绑定一个或多个拦截器。 */
export function UseInterceptors(...interceptors: readonly GraphQLInterceptorInput[]) {
  return (_value: unknown, context: ClassDecoratorContext | ClassMethodDecoratorContext): void => {
    if (context.kind === "class") {
      addClassEnhancer(_value as Function, (enh) => {
        enh.interceptors.push(...interceptors);
      });
    } else if (context.kind === "method") {
      const methodName = String(context.name);
      context.addInitializer(function (this: unknown) {
        if (!this || typeof this !== "object") return;
        const proto = Object.getPrototypeOf(this) as object | null;
        if (proto && shouldRecordForInstance(proto, this)) {
          stageMethodEnhancer(proto, methodName, (enh) => {
            enh.interceptors.push(...interceptors);
          });
        }
      });
    } else {
      throw new GraphQLSchemaError("@UseInterceptors can only decorate a class or method.");
    }
  };
}

/** 在 Resolver 类或方法上附加元数据（供 Guard / Interceptor 读取）。 */
export function SetGraphQLMetadata(key: string | symbol, value: unknown) {
  return (_value: unknown, context: ClassDecoratorContext | ClassMethodDecoratorContext): void => {
    if (context.kind === "class") {
      addClassEnhancer(_value as Function, (enh) => {
        enh.metadata.set(key, value);
      });
    } else if (context.kind === "method") {
      const methodName = String(context.name);
      context.addInitializer(function (this: unknown) {
        if (!this || typeof this !== "object") return;
        const proto = Object.getPrototypeOf(this) as object | null;
        if (proto && shouldRecordForInstance(proto, this)) {
          stageMethodEnhancer(proto, methodName, (enh) => {
            enh.metadata.set(key, value);
          });
        }
      });
    } else {
      throw new GraphQLSchemaError("@SetGraphQLMetadata can only decorate a class or method.");
    }
  };
}
