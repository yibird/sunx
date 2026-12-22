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
