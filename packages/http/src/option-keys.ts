// @sunxjs/transform-ignore
import { isArray } from "@sunxjs/core/internal";
import { HttpDefinitionError } from "./errors/http-error.ts";

export function assertOptionKeys<T extends object>(
  name: string,
  options: T,
  allowed: readonly (keyof NoInfer<T> & string)[],
): void {
  if (!options || typeof options !== "object" || isArray(options)) {
    throw new HttpDefinitionError(`${name} options must be an object.`);
  }
  for (const key of Object.keys(options)) {
    if (!(allowed as readonly string[]).includes(key)) {
      throw new HttpDefinitionError(
        `${name}: unknown option "${key}". Expected one of: ${allowed.join(", ")}.`,
      );
    }
  }
}
