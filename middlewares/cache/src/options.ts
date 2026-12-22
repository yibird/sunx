// @sunxjs/transform-ignore
import { HttpDefinitionError } from "@sunxjs/http";

export function assertKeys(obj: unknown, allowed: readonly string[], label: string): void {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new HttpDefinitionError(`${label} options must be an object.`);
  }
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw new HttpDefinitionError(`${label}: unknown option "${key}".`);
    }
  }
}
