// @sunxjs/transform-ignore
import { HttpDefinitionError } from "../errors/index.ts";
import { isArray, isString } from "@sunxjs/core/internal";

export type CookieOptions = Omit<Bun.CookieInit, "name" | "value">;
export type CookieSecret = string | readonly string[];

export function assertCookieOptions(name: string, options: CookieOptions, label = "Cookie"): void {
  const bad =
    (name.startsWith("__Secure-") && options.secure !== true) ||
    (name.startsWith("__Host-") &&
      (options.secure !== true ||
        (options.path !== undefined && options.path !== "/") ||
        options.domain !== undefined)) ||
    (options.sameSite === "none" && options.secure !== true);
  if (bad) {
    throw new HttpDefinitionError(
      `${label} "${name}" would be rejected by browsers: secure/sameSite/path/domain attributes are invalid.`,
    );
  }
}

export function normalizeCookieSecrets(secret: CookieSecret, label = "Cookie"): readonly string[] {
  const list = isString(secret) ? [secret] : secret;
  if (!isArray(list) || list.length === 0) {
    throw new HttpDefinitionError(
      `${label} signing secret must be a non-empty string or non-empty string array.`,
    );
  }
  for (const key of list) {
    if (!isString(key) || key.length === 0) {
      throw new HttpDefinitionError(`${label} signing secret must not contain empty keys.`);
    }
  }
  return list;
}
