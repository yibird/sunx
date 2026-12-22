export function isOptionsObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function splitNameOrOptions<TOpts extends { readonly name?: string }>(
  nameOrOptions?: string | TOpts,
): TOpts {
  if (typeof nameOrOptions === "string") {
    return { name: nameOrOptions } as TOpts;
  }
  return (nameOrOptions ?? {}) as TOpts;
}
