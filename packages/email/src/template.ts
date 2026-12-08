import type { EmailTemplateOutput, EmailTemplateRenderer } from "./contracts.ts";
import { EmailConfigurationError, EmailTemplateError } from "./errors.ts";

/**
 * 对 HTML 文本中的特殊字符（`&`、`<`、`>`、`"`、`'`）执行安全转义，
 * 复用 Bun 原生 SIMD 加速的 `Bun.escapeHTML`，适用于手写轻量 HTML 邮件模板防 XSS。
 */
export function escapeHtml(value: string): string {
  return Bun.escapeHTML(value);
}

/** 校验命名模板的键名与渲染函数，并返回去除首尾空白后的规范模板名。 */
export function validateTemplateEntry(
  name: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  renderer: EmailTemplateRenderer<any>,
): string {
  if (typeof name !== "string" || name.trim().length === 0) {
    throw new EmailConfigurationError("Email template name must be a non-empty string.");
  }
  if (typeof renderer !== "function") {
    throw new EmailConfigurationError(`Email template "${name}" renderer must be a function.`);
  }
  return name.trim();
}

/**
 * 轻量邮件模板注册表：按名称管理同步或异步模板渲染函数，
 * 并将缺失模板、渲染异常或非法输出统一包装为 `EmailTemplateError`（`SXE9004`）。
 */
export class EmailTemplateRegistry {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly #templates: Map<string, EmailTemplateRenderer<any>>;

  /** 可选接收已预校验的模板键值对，避免初始化时重复校验。 */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  constructor(initialEntries?: readonly (readonly [string, EmailTemplateRenderer<any>])[]) {
    this.#templates = new Map(initialEntries);
  }

  /** 注册或覆盖命名邮件模板；模板名非空且渲染器必须为函数。 */
  register<T>(name: string, renderer: EmailTemplateRenderer<T>): void {
    this.#templates.set(validateTemplateEntry(name, renderer), renderer);
  }

  /** 判断指定名称的模板是否已注册。 */
  has(name: string): boolean {
    if (typeof name !== "string") return false;
    return this.#templates.has(name.trim());
  }

  /** 渲染指定模板并校验其基本输出结构；未注册或渲染失败抛出 `EmailTemplateError`。 */
  async render<T>(name: string, data: T): Promise<EmailTemplateOutput> {
    const normalizedName = typeof name === "string" ? name.trim() : "";
    const renderer = normalizedName.length > 0 ? this.#templates.get(normalizedName) : undefined;
    if (renderer === undefined) {
      throw new EmailTemplateError(
        normalizedName || String(name),
        `Email template "${normalizedName || String(name)}" is not registered.`,
      );
    }

    let output: EmailTemplateOutput;
    try {
      output = await renderer(data);
    } catch (cause) {
      if (cause instanceof EmailTemplateError) {
        throw cause;
      }
      throw new EmailTemplateError(
        normalizedName,
        `Email template "${normalizedName}" failed to render.`,
        { cause },
      );
    }

    if (typeof output !== "object" || output === null || Array.isArray(output)) {
      throw new EmailTemplateError(
        normalizedName,
        `Email template "${normalizedName}" must return an object.`,
      );
    }
    if (typeof output.subject !== "string") {
      throw new EmailTemplateError(
        normalizedName,
        `Email template "${normalizedName}" must return a string subject.`,
      );
    }

    return output;
  }
}
