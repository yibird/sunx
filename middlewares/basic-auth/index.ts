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

export interface BasicAuthCredential {
  readonly username: string;
  readonly password: string;
}

export interface BasicAuthOptions {
  /** 多账号静态凭据表（`{ username: password }` 或 `[{ username, password }]`；与 `username`/`password` 简写互斥）。 */
  readonly users?: Readonly<Record<string, string>> | readonly BasicAuthCredential[];
  /** 单账号简写用户名（须与 `password` 同时提供，与 `users` 互斥）。 */
  readonly username?: string;
  /** 单账号简写密码（须与 `username` 同时提供，与 `users` 互斥）。 */
  readonly password?: string;
  /** `WWW-Authenticate` 保护域名称（默认 `"Restricted"`）。 */
  readonly realm?: string;
  /** 允许的最大 `Authorization` 请求头长度，防止超大 Base64 负载引发哈希 DoS（默认 `8192`）。 */
  readonly maxHeaderBytes?: number;
  /** 认证失败时返回的 `401` 错误消息（默认 `"Unauthorized"`）。 */
  readonly message?: string;
  /** 按请求跳过 Basic Auth 保护的谓词。 */
  readonly skip?: (ctx: HttpContext) => boolean;
  /** 自定义 `401` 响应工厂（仍会传入预构建的 `WWW-Authenticate` 头值）。 */
  readonly onUnauthorized?: (
    ctx: HttpContext,
    wwwAuthenticate: string,
  ) => Response | Promise<Response>;
}

declare module "@sunxjs/http" {
  interface HttpContext {
    /** 由 `@sunxjs/http-basic-auth` 验证通过后注入的已认证用户名。 */
    readonly basicAuthUser?: string;
  }
}

const BASIC_AUTH_USER_KEY = createStateKey<string>("sunx.http.basicAuthUser");
defineContextProperty("basicAuthUser", BASIC_AUTH_USER_KEY);

const ALLOWED_KEYS = [
  "users",
  "username",
  "password",
  "realm",
  "maxHeaderBytes",
  "message",
  "skip",
  "onUnauthorized",
] as const;

const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

interface CompiledCredential {
  readonly username: string;
  readonly userHash: Uint8Array;
  readonly passHash: Uint8Array;
}

function assertOptionKeys(options: unknown): void {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new HttpDefinitionError("basicAuth options must be an object.");
  }
  for (const key of Object.keys(options)) {
    if (!(ALLOWED_KEYS as readonly string[]).includes(key)) {
      throw new HttpDefinitionError(`basicAuth: unknown option "${key}".`);
    }
  }
}

function sha256Bytes(value: string): Uint8Array {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(value);
  return new Uint8Array(hasher.digest());
}

function validateAndCompileCredentials(options: BasicAuthOptions): readonly CompiledCredential[] {
  const hasUsers = options.users !== undefined;
  const hasSingle = options.username !== undefined || options.password !== undefined;

  if (hasUsers && hasSingle) {
    throw new HttpDefinitionError(
      'basicAuth cannot combine "users" with single-credential "username"/"password" options.',
    );
  }
  if (!hasUsers && !hasSingle) {
    throw new HttpDefinitionError(
      'basicAuth requires either "users" or both "username" and "password".',
    );
  }

  const rawPairs: BasicAuthCredential[] = [];
  if (hasSingle) {
    if (typeof options.username !== "string" || typeof options.password !== "string") {
      throw new HttpDefinitionError('basicAuth requires both "username" and "password" strings.');
    }
    rawPairs.push({ username: options.username, password: options.password });
  } else if (Array.isArray(options.users)) {
    for (let i = 0; i < options.users.length; i++) {
      const item = options.users[i];
      if (!item || typeof item !== "object") {
        throw new HttpDefinitionError(
          "basicAuth users array entries must be { username, password } objects.",
        );
      }
      rawPairs.push({
        username: (item as BasicAuthCredential).username,
        password: (item as BasicAuthCredential).password,
      });
    }
  } else if (options.users && typeof options.users === "object") {
    const map = options.users as Readonly<Record<string, string>>;
    for (const [username, password] of Object.entries(map)) {
      rawPairs.push({ username, password });
    }
  } else {
    throw new HttpDefinitionError(
      "basicAuth users must be a non-empty object or credential array.",
    );
  }

  if (rawPairs.length === 0) {
    throw new HttpDefinitionError("basicAuth requires at least one static user credential.");
  }

  const seen = new Set<string>();
  const compiled: CompiledCredential[] = [];
  for (let i = 0; i < rawPairs.length; i++) {
    const { username, password } = rawPairs[i]!;
    if (typeof username !== "string" || username.length === 0) {
      throw new HttpDefinitionError("basicAuth username must be a non-empty string.");
    }
    // RFC 7617 §2: user-id cannot contain ':' because Basic credentials split on the first ':'
    if (username.includes(":") || username.includes("\0")) {
      throw new HttpDefinitionError(
        `basicAuth username "${username}" must not contain ":" or NUL characters (RFC 7617).`,
      );
    }
    if (typeof password !== "string" || password.length === 0 || password.includes("\0")) {
      throw new HttpDefinitionError(
        `basicAuth password for user "${username}" must be a non-empty string without NUL characters.`,
      );
    }
    if (seen.has(username)) {
      throw new HttpDefinitionError(`basicAuth duplicate username "${username}".`);
    }
    seen.add(username);
    compiled.push({
      username,
      userHash: sha256Bytes(username),
      passHash: sha256Bytes(password),
    });
  }
  return compiled;
}

function validateRealm(realm: string): string {
  if (typeof realm !== "string" || realm.length === 0) {
    throw new HttpDefinitionError("basicAuth realm must be a non-empty string.");
  }
  for (let i = 0; i < realm.length; i++) {
    const c = realm.charCodeAt(i);
    if (c < 0x20 || c === 0x7f || c === 0x22 || c === 0x5c) {
      throw new HttpDefinitionError(
        'basicAuth realm must not contain control characters, quotes ("), or backslashes (\\).',
      );
    }
  }
  return realm;
}

interface ParsedBasicAuth {
  readonly valid: boolean;
  readonly username: string;
  readonly password: string;
}

const INVALID_PARSED: ParsedBasicAuth = { valid: false, username: "", password: "" };

/** 零正则解析 RFC 7617 `Authorization: Basic <base64>` 请求头。 */
function parseBasicHeader(header: string | null, maxHeaderBytes: number): ParsedBasicAuth {
  if (header === null || header.length < 7 || header.length > maxHeaderBytes) {
    return INVALID_PARSED;
  }
  // Case-insensitive "Basic" followed by SP (0x20) or HTAB (0x09)
  const c0 = header.charCodeAt(0) | 0x20;
  const c1 = header.charCodeAt(1) | 0x20;
  const c2 = header.charCodeAt(2) | 0x20;
  const c3 = header.charCodeAt(3) | 0x20;
  const c4 = header.charCodeAt(4) | 0x20;
  const sep = header.charCodeAt(5);
  if (
    c0 !== 98 || // 'b'
    c1 !== 97 || // 'a'
    c2 !== 115 || // 's'
    c3 !== 105 || // 'i'
    c4 !== 99 || // 'c'
    (sep !== 0x20 && sep !== 0x09)
  ) {
    return INVALID_PARSED;
  }

  const token = header.slice(6).trim();
  if (token.length === 0 || token.length % 4 !== 0 || !BASE64_RE.test(token)) {
    return INVALID_PARSED;
  }

  const bytes = Buffer.from(token, "base64");
  let decoded: string;
  try {
    decoded = STRICT_UTF8_DECODER.decode(bytes);
  } catch {
    return INVALID_PARSED;
  }
  if (decoded.includes("\0")) {
    return INVALID_PARSED;
  }

  const colon = decoded.indexOf(":");
  if (colon === -1) {
    return { valid: false, username: decoded, password: "" };
  }
  return {
    valid: true,
    username: decoded.slice(0, colon),
    password: decoded.slice(colon + 1),
  };
}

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
