// @sunxjs/transform-ignore
import { HttpDefinitionError, type HttpContext } from "@sunxjs/http";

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

interface CompiledCredential {
  readonly username: string;
  readonly userHash: Uint8Array;
  readonly passHash: Uint8Array;
}

export function assertOptionKeys(options: unknown): void {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new HttpDefinitionError("basicAuth options must be an object.");
  }
  for (const key of Object.keys(options)) {
    if (!(ALLOWED_KEYS as readonly string[]).includes(key)) {
      throw new HttpDefinitionError(`basicAuth: unknown option "${key}".`);
    }
  }
}

export function sha256Bytes(value: string): Uint8Array {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(value);
  return new Uint8Array(hasher.digest());
}

export function validateAndCompileCredentials(
  options: BasicAuthOptions,
): readonly CompiledCredential[] {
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

export function validateRealm(realm: string): string {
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
