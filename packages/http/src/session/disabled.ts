// @sunxjs/transform-ignore
import { HttpDefinitionError } from "../errors/index.ts";
import type { HttpContext, HttpMiddleware } from "../types.ts";
import type { HttpSession } from "./http-session.ts";

/** Minimal zero-dependency session manager used when `HttpModuleOptions.session === false`. */
export interface DisabledSessionManager {
  readonly enabled: false;
  readonly eager: false;
  readonly lifecycleHook: HttpMiddleware<false> | undefined;
  resolveSync(ctx: HttpContext): HttpSession;
  commitSync(ctx: HttpContext, sess: HttpSession): void;
  dispose(): undefined;
}

export const DISABLED_SESSION_MANAGER: DisabledSessionManager = /* @__PURE__ */ Object.freeze({
  enabled: false as const,
  eager: false as const,
  lifecycleHook: undefined,
  resolveSync(): never {
    throw new HttpDefinitionError(
      "HTTP session is disabled (HttpModuleOptions.session is set to false).",
    );
  },
  commitSync(): void {},
  dispose(): undefined {
    return undefined;
  },
});
