export {
  LoggerClosedError,
  LoggerConfigurationError,
  LoggerError,
  LoggerTransportError,
} from "./src/errors.ts";

export { assertLogLevel, isLevelEnabled, LOG_LEVEL_WEIGHTS } from "./src/levels.ts";
export type { ActiveLogLevel } from "./src/levels.ts";

export { getLogContext, runWithLogContext, updateLogContext } from "./src/context.ts";

export {
  createTraceContext,
  createTraceparentHeader,
  formatTraceparent,
  generateSpanId,
  generateTraceId,
  isValidSpanId,
  isValidTraceId,
  parseTraceparent,
} from "./src/trace.ts";

export { emailTraceHook, scheduleTraceWrapper } from "./src/propagators.ts";
export type {
  EmailTraceContext,
  EmailTraceHook,
  EmailTraceHookOptions,
  ScheduleTraceContext,
  ScheduleTraceWrapper,
  ScheduleTraceWrapperOptions,
} from "./src/propagators.ts";

export { serializeError, serializeRequest, serializeResponse } from "./src/serializers.ts";
export { createSanitizer } from "./src/sanitize/index.ts";
export { DEFAULT_MASK_FIELDS } from "./src/sanitize/mask.ts";
export type { CompiledSanitizer } from "./src/sanitize/index.ts";

export { buildFlatRecord } from "./src/formats/record.ts";
export { jsonFormat, safeJsonStringify } from "./src/formats/json.ts";
export { prettyFormat } from "./src/formats/pretty.ts";
export type { JsonFormatOptions } from "./src/formats/json.ts";
export type { PrettyFormatOptions } from "./src/formats/pretty.ts";

export { ConsoleTransport } from "./src/transports/console.ts";
export type { ConsoleTransportOptions, ConsoleWritable } from "./src/transports/console.ts";

export { FileTransport } from "./src/transports/file/transport.ts";
export { parseByteSize } from "./src/transports/file/options.ts";
export type {
  ByteSize,
  FileRotateOptions,
  FileTransportOptions,
} from "./src/transports/file/options.ts";

export { StreamTransport } from "./src/transports/stream.ts";
export type { NodeWritableLike, StreamTransportOptions } from "./src/transports/stream.ts";

export { MemoryTransport } from "./src/transports/memory.ts";
export type { CapturedLogRecord, MemoryTransportOptions } from "./src/transports/memory.ts";

export { createStructuredLogger, isStructuredLogger } from "./src/logger/index.ts";
export { LoggerModule, STRUCTURED_LOGGER } from "./src/module.ts";
export type {
  LoggerModuleAsyncOptions,
  LoggerModuleAsyncResult,
  LoggerModuleOptions,
} from "./src/module.ts";

export { RESERVED_LOG_FIELDS } from "./src/types.ts";
export type {
  CollisionStrategy,
  LogContextProvider,
  LogEntry,
  LogFilter,
  LogFormat,
  LoggerErrorHandler,
  LogMaskCensor,
  LogMaskOptions,
  LogSanitizeOptions,
  LogSerializer,
  LogTemplateFieldSpec,
  LogTemplateFieldType,
  LogTemplateSlotValue,
  LogTemplateValues,
  LogTransport,
  ReservedLogField,
  StructuredLogger,
  StructuredLoggerOptions,
  TraceContext,
} from "./src/types.ts";
