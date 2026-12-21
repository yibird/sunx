import { CliUsageError } from "./errors.ts";
import { suggestClosest } from "./suggest.ts";

export interface FlagValueResult {
  readonly value: string;
  readonly nextIndex: number;
}

/** Reads `--name=value` or `--name value` (or short `-n value`), preventing consuming another flag. */
export function readFlagValue(
  argv: readonly string[],
  index: number,
  displayName: string,
): FlagValueResult {
  const arg = argv[index]!;
  const eqIndex = arg.indexOf("=");
  if (eqIndex !== -1) {
    const value = arg.slice(eqIndex + 1);
    if (value.length === 0) {
      throw new CliUsageError(`Option ${displayName} needs a value.`);
    }
    return { value, nextIndex: index };
  }
  const next = argv[index + 1];
  if (next === undefined || next.startsWith("-")) {
    throw new CliUsageError(`Option ${displayName} needs a value.`);
  }
  return { value: next, nextIndex: index + 1 };
}

/** Expands combined short boolean flags (`-sgd` -> `["-s", "-g", "-d"]`) while preserving `--long` and `-x=val`. */
export function expandShortFlags(
  argv: readonly string[],
  valueShortFlags: ReadonlySet<string> = new Set(),
): string[] {
  const out: string[] = [];
  let passthrough = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (passthrough) {
      out.push(arg);
      continue;
    }
    if (arg === "--") {
      passthrough = true;
      out.push(arg);
      continue;
    }
    if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 2 && !arg.includes("=")) {
      const chars = arg.slice(1);
      if ([...chars].every((ch) => !valueShortFlags.has(ch))) {
        for (const ch of chars) out.push(`-${ch}`);
        continue;
      }
    }
    out.push(arg);
  }
  return out;
}

/** Throws a `CliUsageError` with an optional "Did you mean ...?" suggestion. */
export function unknownFlagError(flag: string, knownFlags: readonly string[]): CliUsageError {
  const hint = suggestClosest(flag, knownFlags);
  return new CliUsageError(
    hint ? `Unknown option "${flag}". Did you mean "${hint}"?` : `Unknown option "${flag}".`,
  );
}

/** Validates an enum option value and attaches a closest-match suggestion on mismatch. */
export function assertEnumChoice<T extends string>(
  optionName: string,
  value: string,
  choices: readonly T[],
): T {
  if ((choices as readonly string[]).includes(value)) {
    return value as T;
  }
  const hint = suggestClosest(value, choices);
  const base = `${optionName} must be one of ${choices.join(", ")} (got "${value}").`;
  throw new CliUsageError(hint ? `${base} Did you mean "${hint}"?` : base);
}
