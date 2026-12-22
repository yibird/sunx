// @sunxjs/transform-ignore
import { timingSafeEqual } from "node:crypto";
import {
  createStateKey,
  defineContextProperty,
  HttpDefinitionError,
  UnauthorizedError,
  type HttpContext,
  type HttpMiddleware,
  type HttpSyncNext,
} from "@sunxjs/http";
import {
  type BasicAuthOptions,
  assertOptionKeys,
  sha256Bytes,
  validateAndCompileCredentials,
  validateRealm,
} from "./src/credentials.ts";
import { parseBasicHeader } from "./src/header.ts";

export type { BasicAuthCredential, BasicAuthOptions } from "./src/credentials.ts";

declare module "@sunxjs/http" {
  interface HttpContext {
    /** 由 `@sunxjs/http-basic-auth` 验证通过后注入的已认证用户名。 */
    readonly basicAuthUser?: string;
  }
}

const BASIC_AUTH_USER_KEY = createStateKey<string>("sunx.http.basicAuthUser");
defineContextProperty("basicAuthUser", BASIC_AUTH_USER_KEY);

/** 读取当前请求通过 Basic Auth 验证的用户名（等价于 `ctx.basicAuthUser`）。 */
export function getBasicAuthUser(ctx: HttpContext): string | undefined {
  return ctx.get(BASIC_AUTH_USER_KEY);
}

/**
 * HTTP Basic 身份验证中间件（RFC 7617），适用于内部管理端点、`/metrics` 指标抓取与预发布预览保护：
 * - 启动期对所有静态用户名与密码执行 SHA-256 预哈希（内存中不保留明文密码）
 * - 每个请求均计算候选用户名与密码的 32 字节 SHA-256 摘要，并对**全部**静态凭据无短路执行双 `timingSafeEqual` 比对——包括未知用户名与格式错误的令牌——彻底消除基于时序的用户枚举侧信道
 * - 标记 `sync: true`：放行与拒绝路径全程零 `Promise` 分配
 */
export function basicAuth(options: BasicAuthOptions): HttpMiddleware {
  assertOptionKeys(options);
  const compiledUsers = validateAndCompileCredentials(options);
  const userCount = compiledUsers.length;
  const realm = validateRealm(options.realm ?? "Restricted");

  const maxHeaderBytes = options.maxHeaderBytes ?? 8_192;
  if (!Number.isInteger(maxHeaderBytes) || maxHeaderBytes < 16) {
    throw new HttpDefinitionError("basicAuth maxHeaderBytes must be an integer >= 16.");
  }
  const message = options.message ?? "Unauthorized";
  if (typeof message !== "string" || message.length === 0) {
    throw new HttpDefinitionError("basicAuth message must be a non-empty string.");
  }
  const skip = options.skip;
  if (skip !== undefined && typeof skip !== "function") {
    throw new HttpDefinitionError("basicAuth skip must be a function.");
  }
  const onUnauthorized = options.onUnauthorized;
  if (onUnauthorized !== undefined && typeof onUnauthorized !== "function") {
    throw new HttpDefinitionError("basicAuth onUnauthorized must be a function.");
  }

  const wwwAuthenticate = `Basic realm="${realm}", charset="UTF-8"`;
  const challengeHeaders = {
    "www-authenticate": wwwAuthenticate,
    "cache-control": "no-store",
  } as const;

  return {
    name: "sunx:http-basic-auth",
    sync: true,
    handle(ctx, next) {
      if (skip?.(ctx)) return (next as HttpSyncNext)();

      const parsed = parseBasicHeader(ctx.headers.get("authorization"), maxHeaderBytes);
      // Always compute both SHA-256 digests and scan every entry without JS `&&` short-circuiting
      const inputUserHash = sha256Bytes(parsed.username);
      const inputPassHash = sha256Bytes(parsed.password);

      let matchedIndex = -1;
      for (let i = 0; i < userCount; i++) {
        const entry = compiledUsers[i]!;
        const userOk = timingSafeEqual(entry.userHash, inputUserHash);
        const passOk = timingSafeEqual(entry.passHash, inputPassHash);
        if (userOk && passOk && matchedIndex === -1) {
          matchedIndex = i;
        }
      }

      if (parsed.valid && matchedIndex !== -1) {
        ctx.set(BASIC_AUTH_USER_KEY, compiledUsers[matchedIndex]!.username);
        return (next as HttpSyncNext)();
      }

      if (onUnauthorized) {
        return onUnauthorized(ctx, wwwAuthenticate);
      }
      throw new UnauthorizedError(message, { headers: challengeHeaders });
    },
  };
}
