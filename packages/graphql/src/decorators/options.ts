import { isString } from "@sunxjs/core/internal";

export function splitNameOrOptions<TOpts extends { readonly name?: string }>(
  nameOrOptions?: string | TOpts,
): TOpts {
  if (isString(nameOrOptions)) {
    return { name: nameOrOptions } as TOpts;
  }
  return (nameOrOptions ?? {}) as TOpts;
}
