import { CliUsageError } from "../errors.ts";

export function parsePositiveInt(optionName: string, raw: string): number {
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0 || num > 65535) {
    throw new CliUsageError(`${optionName} must be an integer between 1 and 65535 (got "${raw}").`);
  }
  return num;
}

export function flagName(arg: string): string {
  const eq = arg.indexOf("=");
  return eq === -1 ? arg : arg.slice(0, eq);
}

export function readFlagValue(
  argv: readonly string[],
  index: number,
  arg: string,
): { readonly value: string; readonly next: number } {
  const eq = arg.indexOf("=");
  if (eq !== -1) {
    const val = arg.slice(eq + 1);
    if (!val) throw new CliUsageError(`Option "${arg.slice(0, eq)}" requires a value.`);
    return { value: val, next: index };
  }
  const nextVal = argv[index + 1];
  if (nextVal === undefined || nextVal.startsWith("-")) {
    throw new CliUsageError(`Option "${arg}" requires a value.`);
  }
  return { value: nextVal, next: index + 1 };
}
