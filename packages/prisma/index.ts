// Module & options
export { PrismaModule } from "./src/module.ts";
export type {
  PrismaCommonOptions,
  PrismaFactoryClientOptions,
  PrismaModuleAsyncOptions,
  PrismaModuleFactoryOptions,
  PrismaModuleOptions,
  PrismaOptionsFactory,
  PrismaPostgresTargetOptions,
  PrismaPrebuiltClientOptions,
  PrismaSqliteTargetOptions,
} from "./src/module.ts";

// Tokens
export {
  DEFAULT_PRISMA_NAME,
  getPrismaToken,
  getPrismaTransactionHostToken,
} from "./src/tokens.ts";

// DI & Transaction decorators
export { InjectPrisma, InjectTransactionHost, Transactional } from "./src/di-decorators.ts";

// Transaction host & helpers
export { PrismaTransactionHost, transactionAware } from "./src/transaction.ts";
export type {
  AfterCommitCallback,
  PrismaClientLike,
  PrismaTransactionOptions,
  PrismaTransactionalOptions,
  PrismaTxConfig,
} from "./src/transaction.ts";

// Health check
export { prismaCheck } from "./src/health.ts";
export type { PrismaCheckOptions } from "./src/health.ts";

// Errors & events
export {
  PrismaClientNotFoundError,
  PrismaClosedError,
  PrismaConfigurationError,
  PrismaError,
  PrismaTransactionError,
  TransactionFinishedError,
  TransactionFinishedError as PrismaTransactionFinishedError,
  classifyPrismaError,
  prismaErrors,
} from "./src/errors.ts";
export type { ClassifiedPrismaError, PrismaErrorKind } from "./src/errors.ts";

export { PRISMA_EVENTS } from "./src/events.ts";
export type {
  PrismaClientClosedEvent,
  PrismaClientConnectedEvent,
  PrismaEventName,
  PrismaEventPayloadMap,
  PrismaTransactionAfterCommitFailedEvent,
  PrismaTransactionCommittedEvent,
  PrismaTransactionRolledBackEvent,
  PrismaTransactionStartedEvent,
  TransactionPropagation,
} from "./src/events.ts";
