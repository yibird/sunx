import { timingSafeEqual } from "node:crypto";
import type { BunRequest } from "bun";
import { HttpDefinitionError } from "./error/errors.ts";

/** 写入或删除 Cookie 时支持的属性选项（不包含 name 与 value）。 */
export type CookieOptions = Omit<Bun.CookieInit, "name" | "value">;

/**
 * 签名 Cookie 使用的密钥：
 * - 单密钥字符串，或非空密钥数组（第 1 个密钥用于签名，数组内任一密钥均可用于验签以支持零停机密钥轮换）。
 */
export type CookieSecret = string | readonly string[];

const SIGNED_PREFIX = "s:";

/** 按 RFC 6265 解析请求 `Cookie` 头：去除成对双引号、宽容解码，并遵循同名首个生效原则。 */
function parseRequestCookies(request: BunRequest): Map<string, string> {
  const parsed = new Map<string, string>();
  const header = request.headers.get("cookie");
  if (!header) return parsed;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    const name = part.slice(0, index).trim();
    if (!name) continue;
    // RFC 6265 §5.4：同名 Cookie 出现多次时，最先出现的（通常路径更具体）生效。
    if (parsed.has(name)) continue;
    let value = part.slice(index + 1).trim();
    // RFC 6265 §4.1.1：剥离包裹 cookie-value 的成对双引号。
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    let decoded = value;
    try {
      decoded = decodeURIComponent(value);
    } catch {
      // 非法百分号编码不应让请求失败；按原始文本保留。
    }
    parsed.set(name, decoded);
  }
  return parsed;
}

/** 拦截浏览器必然拒绝或存在安全隐患的 Cookie 属性组合。 */
function assertBrowserAccepted(name: string, options: CookieOptions): void {
  const broken =
    (name.startsWith("__Secure-") && options.secure !== true) ||
    (name.startsWith("__Host-") &&
      (options.secure !== true ||
        (options.path !== undefined && options.path !== "/") ||
        options.domain !== undefined)) ||
    (options.sameSite === "none" && options.secure !== true);
  if (broken) {
    throw new HttpDefinitionError(
      `Cookie "${name}" would be rejected by browsers: secure/sameSite/path/domain attributes are invalid.`,
    );
  }
}

/** 校验并返回规范化后的非空密钥列表。 */
function normalizeSecrets(secret: CookieSecret): readonly string[] {
  const list = typeof secret === "string" ? [secret] : secret;
  if (!Array.isArray(list) || list.length === 0) {
    throw new HttpDefinitionError(
      "Cookie signing secret must be a non-empty string or non-empty string array.",
    );
  }
  for (const key of list) {
    if (typeof key !== "string" || key.length === 0) {
      throw new HttpDefinitionError("Cookie signing secret must not contain empty keys.");
    }
  }
  return list;
}

/** 计算与 Cookie 名称绑定的 HMAC-SHA256 base64url 摘要（防止跨 Cookie 名搬运签名值）。 */
function computeCookieMac(name: string, value: string, secret: string): Uint8Array {
  const hasher = new Bun.CryptoHasher("sha256", secret);
  hasher.update(name);
  hasher.update("=");
  hasher.update(value);
  return hasher.digest();
}

function encodeBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function decodeBase64Url(input: string): Uint8Array | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return undefined;
  const decoded = Buffer.from(input, "base64url");
  // 32 字节编码为 43 个 base64url 字符，末字符的低 2 位是未使用的。
  // 拒绝非规范编码，避免同一摘要存在多个可接受的表示（签名可塑性）。
  if (decoded.length !== 32 || decoded.toString("base64url") !== input) return undefined;
  return decoded;
}

/**
 * 组合 `name + path + domain` 作为待下发键，允许同请求内对不同路径/域名分别执行删除与重设
 *（例如迁移路径时 `delete("sid", { path: "/old" })` + `set("sid", "new", { path: "/" })`）。
 */
function pendingKey(name: string, options: CookieOptions): string {
  return `${name}\0${options.path ?? ""}\0${options.domain ?? ""}`;
}

/** 请求 Cookie 懒解析读取 + HMAC-SHA256 签名校验 + 响应 `Set-Cookie` 延迟提交容器。 */
export class CookieJar {
  readonly #request: BunRequest;
  #incoming: Map<string, string> | undefined;
  #pending: Map<string, string> | undefined;

  constructor(request: BunRequest) {
    this.#request = request;
  }

  /** 读取请求中指定名称的 Cookie 值。 */
  get(name: string): string | undefined {
    return this.#read().get(name);
  }

  /** 一次性以只读无原型对象返回请求中的所有 Cookie 键值对。 */
  getAll(): Readonly<Record<string, string>> {
    const out: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const [k, v] of this.#read()) {
      out[k] = v;
    }
    return Object.freeze(out);
  }

  /** 判断请求是否携带指定名称的 Cookie。 */
  has(name: string): boolean {
    return this.#read().has(name);
  }

  /** 登记一条待写入响应的 `Set-Cookie`；同 `name + path + domain` 的后续写入会覆盖前值；返回 `this` 支持链式调用。 */
  set(name: string, value: string, options: CookieOptions = {}): this {
    assertBrowserAccepted(name, options);
    (this.#pending ??= new Map()).set(
      pendingKey(name, options),
      new Bun.Cookie(name, value, options).serialize(),
    );
    return this;
  }

  /**
   * 使用 HMAC-SHA256 签名后写入 Cookie（将 Cookie 名称与值绑定，防篡改与跨名搬运）。
   * 传入密钥数组时使用第 1 个密钥签名，配合 `getSigned()` 可实现零停机密钥轮换；返回 `this` 支持链式调用。
   */
  setSigned(name: string, value: string, secret: CookieSecret, options: CookieOptions = {}): this {
    const secrets = normalizeSecrets(secret);
    const mac = encodeBase64Url(computeCookieMac(name, value, secrets[0]!));
    return this.set(name, `${SIGNED_PREFIX}${value}.${mac}`, options);
  }

  /**
   * 读取并验证由 `setSigned()` 写入的签名 Cookie；使用恒定时间比对防时序攻击。
   * 传入密钥数组时按顺序尝试验签；缺失、格式非法或签名不匹配均返回 `undefined`。
   */
  getSigned(name: string, secret: CookieSecret): string | undefined {
    const secrets = normalizeSecrets(secret);
    const raw = this.get(name);
    if (raw === undefined || !raw.startsWith(SIGNED_PREFIX)) return undefined;
    const dotIndex = raw.lastIndexOf(".");
    if (dotIndex < SIGNED_PREFIX.length) return undefined;
    const value = raw.slice(SIGNED_PREFIX.length, dotIndex);
    const macEncoded = raw.slice(dotIndex + 1);
    const receivedMac = decodeBase64Url(macEncoded);
    if (!receivedMac) return undefined;

    for (const key of secrets) {
      const expectedMac = computeCookieMac(name, value, key);
      if (
        expectedMac.byteLength === receivedMac.byteLength &&
        timingSafeEqual(expectedMac, receivedMac)
      ) {
        return value;
      }
    }
    return undefined;
  }

  /** 登记一条立即过期的 `Set-Cookie` 以删除客户端 Cookie，并校验安全前缀属性；返回 `this` 支持链式调用。 */
  delete(name: string, options: CookieOptions = {}): this {
    assertBrowserAccepted(name, options);
    (this.#pending ??= new Map()).set(
      pendingKey(name, options),
      new Bun.Cookie(name, "", { ...options, maxAge: 0, expires: new Date(0) }).serialize(),
    );
    return this;
  }

  /** 遍历请求中解析出的全部 Cookie 键值对。 */
  entries(): IterableIterator<[string, string]> {
    return this.#read().entries();
  }

  /**
   * 将待写 Cookie 合并到最终响应。
   *
   * 始终返回新响应：调用方可能复用同一个 `Response` 实例（例如缓存的 JSON 响应），
   * 原地 `headers.append("set-cookie", ...)` 会让上一个请求的 Cookie 泄漏给后续请求。
   * 新响应保留原状态、statusText、body 与全部响应头。
   */
  apply(response: Response): Response {
    if (!this.#pending || this.#pending.size === 0) return response;
    // Response.error()（status 0）无法通过构造函数重建，只能原地写入；它没有可复用 body。
    if (response.status === 0) {
      for (const cookie of this.#pending.values()) response.headers.append("set-cookie", cookie);
      return response;
    }
    const headers = new Headers(response.headers);
    for (const cookie of this.#pending.values()) headers.append("set-cookie", cookie);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  #read(): Map<string, string> {
    return (this.#incoming ??= parseRequestCookies(this.#request));
  }
}
