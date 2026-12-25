// @sunxjs/transform-ignore
import { HttpDefinitionError } from "../errors/index.ts";
import type { MiddlewareInput } from "../module.ts";
import type { MetadataKey } from "../types.ts";
import {
  setClassMetadataEntry,
  setMethodMetadataEntry,
  unshiftClassMiddleware,
  unshiftMethodMiddleware,
} from "./metadata.ts";

export function Middleware(...middlewares: readonly MiddlewareInput[]) {
  return <T>(target: T, ctx: ClassDecoratorContext | ClassMethodDecoratorContext): T => {
    if (ctx.kind === "class") {
      unshiftClassMiddleware(target as unknown as Function, middlewares);
    } else if (ctx.kind === "method") {
      unshiftMethodMiddleware(target as unknown as Function, middlewares);
    } else {
      throw new HttpDefinitionError(
        "@Middleware can only decorate a controller class or route method.",
      );
    }
    return target;
  };
}

export function SetMetadata<T>(key: MetadataKey<T>, value: NoInfer<T>) {
  return <Target>(
    target: Target,
    ctx: ClassDecoratorContext | ClassMethodDecoratorContext,
  ): Target => {
    if (ctx.kind === "class") {
      setClassMetadataEntry(target as unknown as Function, key, value);
    } else if (ctx.kind === "method") {
      setMethodMetadataEntry(target as unknown as Function, key, value);
    } else {
      throw new HttpDefinitionError(
        "@SetMetadata can only decorate a controller class or route method.",
      );
    }
    return target;
  };
}
