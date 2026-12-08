export { createMailer, Mailer } from "./src/mailer.ts";
export type { MailerOptions } from "./src/mailer.ts";

export { EmailModule } from "./src/module.ts";
export type { EmailModuleAsyncOptions, EmailModuleOptions } from "./src/module.ts";

export { MemoryEmailTransport } from "./src/transports/memory.ts";
export type { MemoryEmailRecord, MemoryEmailTransportOptions } from "./src/transports/memory.ts";

export { LogEmailTransport } from "./src/transports/log.ts";
export type { LogEmailTransportOptions } from "./src/transports/log.ts";

export { escapeHtml } from "./src/template.ts";

export type {
  EmailAddressInput,
  EmailAddressObject,
  EmailAttachmentInput,
  EmailBeforeSendContext,
  EmailBeforeSendHook,
  EmailBody,
  EmailClock,
  EmailMessage,
  EmailMessageBase,
  EmailObservation,
  EmailObserver,
  EmailOperation,
  EmailOperationOutcome,
  EmailRetryOptions,
  EmailSendResult,
  EmailTag,
  EmailTemplateData,
  EmailTemplateMap,
  EmailTemplateMessage,
  EmailTemplateOutput,
  EmailTemplateRenderer,
  EmailTransport,
  NormalizedEmailAddress,
  NormalizedEmailAttachment,
  NormalizedEmailMessage,
} from "./src/contracts.ts";

export {
  EMAIL_ERROR_CODES,
  EmailCapabilityError,
  EmailClosedError,
  EmailConfigurationError,
  EmailError,
  EmailTemplateError,
  EmailTransportError,
  EmailValidationError,
} from "./src/errors.ts";
export type { EmailErrorCode, EmailTransportErrorOptions } from "./src/errors.ts";
