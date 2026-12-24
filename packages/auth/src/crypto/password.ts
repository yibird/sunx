import { AuthConfigurationError, AuthCryptoError } from "../errors.ts";
import { isString } from "@sunxjs/core/internal";

export type PasswordAlgorithm = "argon2id" | "argon2d" | "argon2i" | "bcrypt";

export interface PasswordHashOptions {
  /** 哈希算法，默认 `"argon2id"`（OWASP 推荐）。 */
  readonly algorithm?: PasswordAlgorithm;
  /** Argon2 内存开销（KiB，Bun 默认 65536）。 */
  readonly memoryCost?: number;
  /** Argon2 迭代次数（Bun 默认 2）。 */
  readonly timeCost?: number;
  /** Bcrypt 计算因子（4–31，默认 10）。 */
  readonly cost?: number;
  /** 最大允许明文密码 UTF-8 字节数，默认 `1024`（防止超大载荷触发 DoS）。 */
  readonly maxPasswordBytes?: number;
}

const DEFAULT_MAX_PASSWORD_BYTES = 1024;
const VALID_ALGORITHMS = new Set<PasswordAlgorithm>(["argon2id", "argon2d", "argon2i", "bcrypt"]);

function assertMaxPasswordBytes(value: number | undefined): number {
  const max = value ?? DEFAULT_MAX_PASSWORD_BYTES;
  if (!Number.isInteger(max) || max < 1) {
    throw new AuthConfigurationError("maxPasswordBytes must be a positive integer.");
  }
  return max;
}

function assertPasswordOptions(options: PasswordHashOptions): {
  readonly algorithm: PasswordAlgorithm;
  readonly maxPasswordBytes: number;
} {
  const algorithm = options.algorithm ?? "argon2id";
  if (!VALID_ALGORITHMS.has(algorithm)) {
    throw new AuthConfigurationError(`Unsupported password algorithm "${String(algorithm)}".`);
  }
  if (
    options.memoryCost !== undefined &&
    (!Number.isInteger(options.memoryCost) || options.memoryCost < 8)
  ) {
    throw new AuthConfigurationError("Argon2 memoryCost must be an integer >= 8.");
  }
  if (
    options.timeCost !== undefined &&
    (!Number.isInteger(options.timeCost) || options.timeCost < 1)
  ) {
    throw new AuthConfigurationError("Argon2 timeCost must be an integer >= 1.");
  }
  if (
    options.cost !== undefined &&
    (!Number.isInteger(options.cost) || options.cost < 4 || options.cost > 31)
  ) {
    throw new AuthConfigurationError("Bcrypt cost must be an integer between 4 and 31.");
  }
  return {
    algorithm,
    maxPasswordBytes: assertMaxPasswordBytes(options.maxPasswordBytes),
  };
}

/**
 * 使用 Bun 原生 `Bun.password`（默认 `argon2id`）安全哈希明文密码。
 * 对空字符串与超大密码载荷做前置边界保护。
 */
export async function hashPassword(
  password: string,
  options: PasswordHashOptions = {},
): Promise<string> {
  const { algorithm, maxPasswordBytes } = assertPasswordOptions(options);
  if (!isString(password) || password.length === 0) {
    throw new AuthCryptoError("Password must be a non-empty string.");
  }
  const byteLength = Buffer.byteLength(password, "utf8");
  if (byteLength > maxPasswordBytes) {
    throw new AuthCryptoError(`Password exceeds maximum length of ${maxPasswordBytes} bytes.`);
  }

  try {
    if (algorithm === "bcrypt") {
      return await Bun.password.hash(password, {
        algorithm: "bcrypt",
        ...(options.cost === undefined ? {} : { cost: options.cost }),
      });
    }
    return await Bun.password.hash(password, {
      algorithm,
      ...(options.memoryCost === undefined ? {} : { memoryCost: options.memoryCost }),
      ...(options.timeCost === undefined ? {} : { timeCost: options.timeCost }),
    });
  } catch (cause) {
    throw new AuthCryptoError("Failed to hash password.", { cause });
  }
}

/**
 * 使用 `Bun.password.verify` 校验明文密码与 PHC / Bcrypt 哈希；
 * 对非法入参或格式错误的哈希安全返回 `false`。
 */
export async function verifyPassword(
  password: string,
  hash: string,
  options: { readonly maxPasswordBytes?: number } = {},
): Promise<boolean> {
  const maxPasswordBytes = assertMaxPasswordBytes(options.maxPasswordBytes);
  if (!isString(password) || password.length === 0) return false;
  if (!isString(hash) || hash.length === 0) return false;
  if (Buffer.byteLength(password, "utf8") > maxPasswordBytes) return false;

  try {
    return await Bun.password.verify(password, hash);
  } catch {
    return false;
  }
}

const ARGON2_RE = /^\$(argon2id|argon2d|argon2i)\$(?:v=\d+\$)?m=(\d+),t=(\d+),p=\d+\$/;
const BCRYPT_RE = /^\$2[aby]\$(\d{2})\$/;

/**
 * 判断已有密码哈希是否落后于目标算法或参数，用于用户成功登录后平滑升级哈希强度。
 */
export function needsPasswordRehash(hash: string, options: PasswordHashOptions = {}): boolean {
  const { algorithm } = assertPasswordOptions(options);
  if (!isString(hash) || hash.length === 0) return true;

  if (algorithm === "bcrypt") {
    const match = BCRYPT_RE.exec(hash);
    if (!match) return true;
    const currentCost = Number(match[1]);
    if (options.cost !== undefined && currentCost !== options.cost) {
      return true;
    }
    return false;
  }

  const match = ARGON2_RE.exec(hash);
  if (!match) return true;
  const currentAlg = match[1];
  const currentMemory = Number(match[2]);
  const currentTime = Number(match[3]);
  if (currentAlg !== algorithm) return true;
  if (options.memoryCost !== undefined && currentMemory !== options.memoryCost) return true;
  if (options.timeCost !== undefined && currentTime !== options.timeCost) return true;
  return false;
}
