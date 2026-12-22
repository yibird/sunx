import type { LogLevel } from "@sunxjs/core";
import { LOG_LEVEL_WEIGHTS } from "../levels.ts";
import type { RootLoggerState } from "./state.ts";
import { prepareStaticContext } from "./static-context.ts";
import { createDispatch } from "./dispatch.ts";

function createLevelCache(state: RootLoggerState, staticPackage: string | undefined) {
  const thresholdFor = (packageName?: string): LogLevel => {
    const targetPkg = packageName ?? staticPackage;
    if (targetPkg !== undefined) {
      const override = state.packageLevels.get(targetPkg);
      if (override !== undefined) return override;
    }
    return state.level;
  };

  const computeEffectiveMinWeight = (): number => {
    if (state.closed || state.transports.length === 0) return 1000;
    const tw = LOG_LEVEL_WEIGHTS[thresholdFor()];
    return tw > state.minTransportWeight ? tw : state.minTransportWeight;
  };

  const levels = {
    version: state.version,
    minWeight: computeEffectiveMinWeight(),
    hasPackageLevels: state.packageLevels.size > 0,
  };
  const syncLevelCache = (): void => {
    levels.minWeight = computeEffectiveMinWeight();
    levels.hasPackageLevels = state.packageLevels.size > 0;
    levels.version = state.version;
  };
  return { levels, thresholdFor, syncLevelCache };
}

export function createLoggerRuntime(
  state: RootLoggerState,
  staticContext: Readonly<Record<string, unknown>>,
  childContext: Readonly<Record<string, unknown>> | undefined,
  staticCleanKeys: ReadonlySet<string>,
) {
  const fields = prepareStaticContext(state, staticContext, childContext, staticCleanKeys);
  const output = createDispatch(state, fields);
  const { levels, thresholdFor, syncLevelCache } = createLevelCache(state, fields.staticPackage);
  return {
    state,
    fields,
    output,
    staticContext,
    childContext,
    staticCleanKeys,
    levels,
    thresholdFor,
    syncLevelCache,
  };
}

export type LoggerRuntime = ReturnType<typeof createLoggerRuntime>;
