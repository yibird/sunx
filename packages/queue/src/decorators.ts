import type { JobContext } from "./contracts.ts";
import { QueueDefinitionError } from "./errors.ts";
import { assertJobName, assertQueueName } from "./options/validation.ts";
import { normalizeProcessorOptions } from "./options/jobs.ts";
import { type ProcessorOptions } from "./options/types.ts";
import type { QueueDefinition } from "./queue/types.ts";

/** `@Processor` 装饰器存储在类上的只读元数据。 */
export interface ProcessorMetadata {
  readonly queue: string;
  readonly options: ProcessorOptions;
}

/** `@Process` 装饰器存储在方法函数上的只读元数据。 */
export interface ProcessMethodMetadata {
  /** 匹配的任务名；`"*"` 表示该队列的默认/兜底处理器。 */
  readonly jobName: string;
}

// 仅保存在各自 WeakMap 中：类元数据不沿继承链隐式继承，方法元数据随函数对象绑定。
const processorRegistry = new WeakMap<Function, ProcessorMetadata>();
const processMethodRegistry = new WeakMap<Function, ProcessMethodMetadata>();

/**
 * 声明队列处理器类的装饰器；支持队列名称字符串或 `defineQueue()` 强类型定义。
 * 支持标准 TC39 装饰器语法，并兼容可选 context 的直接调用形式。
 */
export function Processor(
  queueName: string | QueueDefinition<string, Readonly<Record<string, unknown>>>,
  options?: ProcessorOptions,
) {
  const rawName =
    typeof queueName === "object" && queueName !== null && "~sunx.queue" in queueName
      ? queueName.name
      : queueName;
  const queue = assertQueueName(rawName, "@Processor queueName");
  const normalizedOptions = normalizeProcessorOptions(
    options,
    `@Processor("${queue}")`,
    QueueDefinitionError,
  );
  const metadata: ProcessorMetadata = Object.freeze({ queue, options: normalizedOptions });

  return <T extends abstract new (...args: never[]) => object>(
    target: T,
    context?: ClassDecoratorContext,
  ): T => {
    if (typeof target !== "function" || (context !== undefined && context.kind !== "class")) {
      throw new QueueDefinitionError("@Processor can only decorate a class.");
    }
    if (processorRegistry.has(target)) {
      throw new QueueDefinitionError(
        `Class "${target.name || "<anonymous>"}" is already decorated with @Processor.`,
      );
    }
    processorRegistry.set(target, metadata);
    return target;
  };
}

/**
 * 声明单个任务处理方法的装饰器。
 * 省略 `jobName` 或传入 `"*"` 时，该方法作为对应队列的默认兜底处理器。
 * 拒绝修饰静态方法、私有方法（`#method`）、Symbol 方法或重复应用在同一方法上。
 */
export function Process(jobName = "*") {
  const normalizedJobName = assertJobName(jobName, "@Process jobName");
  const metadata: ProcessMethodMetadata = Object.freeze({ jobName: normalizedJobName });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return <T extends (job: JobContext<any>) => unknown>(
    value: T,
    context: ClassMethodDecoratorContext,
  ): T => {
    if (
      context.kind !== "method" ||
      context.static ||
      context.private ||
      typeof context.name !== "string" ||
      context.name.startsWith("#")
    ) {
      throw new QueueDefinitionError(
        `@Process("${normalizedJobName}") must decorate a public, string-named instance method (got "${String(context.name)}").`,
      );
    }
    if (processMethodRegistry.has(value)) {
      throw new QueueDefinitionError(
        `Method "${context.name}" is already decorated with @Process.`,
      );
    }
    processMethodRegistry.set(value, metadata);
    return value;
  };
}

/** 读取类自身的 `@Processor` 元数据（不会隐式读取父类元数据）。 */
export function getProcessorMetadata(target: Function): ProcessorMetadata | undefined {
  return processorRegistry.get(target);
}

/** 读取方法函数上的 `@Process` 元数据。 */
export function getProcessMethodMetadata(fn: Function): ProcessMethodMetadata | undefined {
  return processMethodRegistry.get(fn);
}
