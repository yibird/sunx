// @sunxjs/transform-ignore
import { HttpDefinitionError } from "@sunxjs/http";

export interface HstsOptions {
  readonly maxAge?: number;
  readonly includeSubDomains?: boolean;
  readonly preload?: boolean;
}

export interface HelmetOptions {
  readonly contentTypeOptions?: string | false;
  readonly frameOptions?: "DENY" | "SAMEORIGIN" | (string & {}) | false;
  readonly referrerPolicy?: string | false;
  readonly crossOriginOpenerPolicy?: string | false;
  readonly crossOriginResourcePolicy?: string | false;
  readonly hsts?: boolean | string | HstsOptions;
  readonly csp?: string | false;
  readonly permissionsPolicy?: string | false;
}

/** Alias of `HelmetOptions` for migration compatibility. */
export type SecurityHeadersOptions = HelmetOptions;

const ALLOWED_KEYS = [
  "contentTypeOptions",
  "frameOptions",
  "referrerPolicy",
  "crossOriginOpenerPolicy",
  "crossOriginResourcePolicy",
  "hsts",
  "csp",
  "permissionsPolicy",
] as const;

export function assertOptionKeys(options: unknown): void {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new HttpDefinitionError("helmet options must be an object.");
  }
  for (const key of Object.keys(options)) {
    if (!(ALLOWED_KEYS as readonly string[]).includes(key)) {
      throw new HttpDefinitionError(`helmet: unknown option "${key}".`);
    }
  }
}
