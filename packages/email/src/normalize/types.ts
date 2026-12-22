import type { NormalizedEmailAddress } from "../contracts.ts";

/** 规范化单封邮件时可继承的默认发件与安全重定向配置。 */
export interface NormalizeMessageDefaults {
  readonly from?: NormalizedEmailAddress;
  readonly replyTo?: readonly NormalizedEmailAddress[];
  readonly headers?: Readonly<Record<string, string>>;
  readonly overrideTo?: readonly NormalizedEmailAddress[];
}

/** 规范化单封邮件时的附件安全上限。 */
export interface NormalizeMessageLimits {
  readonly maxAttachments: number;
  readonly maxTotalAttachmentBytes: number;
}
