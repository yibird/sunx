import {
  indexClassProviderModules,
  ProviderNotReadyError,
  type InjectionToken,
  type ModuleInput,
  type ModuleRef,
  type ModuleRegistry,
} from "@sunxjs/core";
import { scheduledMethods } from "../decorators.ts";
import { discoverScheduledMethods, tokenName } from "../discovery.ts";
import type { Clock } from "../engine.ts";
import { DuplicateScheduleError, ScheduleDefinitionError } from "../errors.ts";
import { moduleInputName } from "../options/validation.ts";
import { normalizeScheduleDefinition } from "../options/definition.ts";
import { type NormalizedScheduleModuleOptions } from "../options/types.ts";
import type { NormalizedScheduleDefinition, ScheduleTask, ScheduleTaskContext } from "../types.ts";
import { sourceFromMetadata } from "./types.ts";
import { isFunc } from "@sunxjs/core/internal";

export interface PreparedCandidate {
  readonly definition: NormalizedScheduleDefinition;
  readonly task: ScheduleTask;
}

/** 从模块句柄解析单例 Provider（兼容异步惰性单例并拒绝 Transient / Scoped）。 */
async function resolveSingletonProvider(
  ref: ModuleRef,
  token: InjectionToken<object>,
): Promise<unknown> {
  try {
    try {
      return ref.get(token);
    } catch (cause) {
      if (!(cause instanceof ProviderNotReadyError)) throw cause;
      await ref.resolve(token);
      return ref.get(token);
    }
  } catch (cause) {
    throw new ScheduleDefinitionError(
      `Unable to resolve scheduled provider "${tokenName(token)}" from module "${ref.name}". ` +
        "Decorated schedules require a singleton provider.",
      { cause },
    );
  }
}

/**
 * 发现并校验模块配置中的声明式调度 Provider，返回待原子提交的候选条目列表。
 */
export async function discoverScheduleCandidates(
  options: NormalizedScheduleModuleOptions,
  modules: ModuleRegistry,
  clock: Clock,
  hasExistingId: (id: string) => boolean,
): Promise<PreparedCandidate[]> {
  const hasExplicit =
    options.explicitDiscovery ?? (options.schedules.length > 0 || options.modules.length > 0);
  const scanAll = !hasExplicit && options.autoDiscover !== false;
  if (!scanAll && options.schedules.length === 0 && options.modules.length === 0) return [];

  for (const module of options.modules) {
    try {
      modules.module(module);
    } catch (cause) {
      throw new ScheduleDefinitionError(
        `ScheduleModuleOptions.modules contains "${moduleInputName(module)}", which is not part of the application graph. ` +
          "Import it in the root module or add it to ScheduleModuleOptions.imports.",
        { cause },
      );
    }
  }

  const classProviders = modules.classProviders();
  const classModules = indexClassProviderModules(classProviders);

  const resolveProviderModule = (
    token: InjectionToken<object>,
    explicit: ModuleInput | undefined,
  ): ModuleInput => {
    if (explicit !== undefined) return explicit;
    const inferred = classModules.get(token);
    if (inferred === undefined) {
      throw new ScheduleDefinitionError(
        `Cannot infer module for schedule provider "${tokenName(token)}"; declare it as a class Provider or pass an explicit module.`,
      );
    }
    if (inferred.length > 1) {
      const names = inferred.map((m) => moduleInputName(m)).join(", ");
      throw new ScheduleDefinitionError(
        `Ambiguous module for schedule provider "${tokenName(token)}": declared in ${names}. Pass an explicit module.`,
      );
    }
    return inferred[0]!;
  };

  // 按 (module, token) 二元组记录已登记的 Provider，避免不同模块私有 Token 误去重。
  const requested: Array<{
    readonly provider: InjectionToken<object>;
    readonly module: ModuleInput;
  }> = [];
  const requestedByModule = new Map<ModuleInput, Set<InjectionToken>>();
  const markRequested = (module: ModuleInput, token: InjectionToken): void => {
    let tokens = requestedByModule.get(module);
    if (!tokens) {
      tokens = new Set();
      requestedByModule.set(module, tokens);
    }
    tokens.add(token);
  };

  for (const scheduled of options.schedules) {
    const providerModule = resolveProviderModule(scheduled.provider, scheduled.module);
    markRequested(providerModule, scheduled.provider);
    requested.push({ provider: scheduled.provider, module: providerModule });
  }

  const discoveredModules = scanAll ? undefined : new Set(options.modules);
  if (scanAll || discoveredModules!.size > 0) {
    for (const descriptor of classProviders) {
      if (discoveredModules !== undefined && !discoveredModules.has(descriptor.module)) continue;
      const token = descriptor.token as InjectionToken<object>;
      if (requestedByModule.get(descriptor.module)?.has(token)) continue;
      if (scheduledMethods(descriptor.ctor.prototype).next().done !== false) continue;
      markRequested(descriptor.module, token);
      requested.push({ provider: token, module: descriptor.module });
    }
  }

  const candidates: PreparedCandidate[] = [];
  const ids = new Set<string>();

  for (const scheduled of requested) {
    let ref: ModuleRef;
    try {
      ref = modules.module(scheduled.module);
    } catch (cause) {
      throw new ScheduleDefinitionError(
        `Schedule provider "${tokenName(scheduled.provider)}" requires its module to be part of the application graph.`,
        { cause },
      );
    }

    const instance = await resolveSingletonProvider(ref, scheduled.provider);
    if (instance === null || typeof instance !== "object") {
      throw new ScheduleDefinitionError(
        `Scheduled provider "${tokenName(scheduled.provider)}" must resolve to an object.`,
      );
    }

    const methods = discoverScheduledMethods(instance);
    if (methods.length === 0) {
      throw new ScheduleDefinitionError(
        `Scheduled provider "${tokenName(scheduled.provider)}" in module "${ref.name}" declares no @Cron, @Interval, or @Once methods.`,
      );
    }

    const providerName = tokenName(scheduled.provider);
    const now = clock.now();
    for (const method of methods) {
      const definition = normalizeScheduleDefinition(
        method.definition,
        options,
        sourceFromMetadata(ref.name, providerName, method.name),
        `${providerName}.${method.name}`,
        now,
      );
      if (hasExistingId(definition.id) || ids.has(definition.id)) {
        throw new DuplicateScheduleError(definition.id);
      }
      const handler = (instance as Record<string, unknown>)[method.name];
      if (!isFunc(handler)) {
        throw new ScheduleDefinitionError(
          `Scheduled method "${providerName}.${method.name}" is not callable.`,
        );
      }
      ids.add(definition.id);
      candidates.push({
        definition,
        task: ((context: ScheduleTaskContext) =>
          (handler as (this: object, context: ScheduleTaskContext) => unknown).call(
            instance,
            context,
          )) as ScheduleTask,
      });
    }
  }

  return candidates;
}
