/** Abstract I/O sink injected into `runCli()` and commands so tests can capture output cleanly. */
export interface CliIo {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  stdout(line: string): void;
  stderr(line: string): void;
}

/** Creates a `CliIo` backed by standard process streams, with optional overrides for tests. */
export function createProcessIo(overrides: Partial<CliIo> = {}): CliIo {
  return {
    cwd: overrides.cwd ?? process.cwd(),
    env: overrides.env ?? process.env,
    stdout: overrides.stdout ?? ((line) => console.log(line)),
    stderr: overrides.stderr ?? ((line) => console.error(line)),
  };
}

function supportsColor(
  env: Readonly<Record<string, string | undefined>>,
  isTty: boolean | undefined,
): boolean {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
  if (env.TERM === "dumb") return false;
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== "0") return true;
  return Boolean(isTty);
}

export interface ColorPalette {
  readonly bold: (text: string) => string;
  readonly dim: (text: string) => string;
  readonly green: (text: string) => string;
  readonly cyan: (text: string) => string;
  readonly yellow: (text: string) => string;
  readonly red: (text: string) => string;
}

function wrap(code: string, enabled: boolean): (text: string) => string {
  return enabled ? (text) => `\u001b[${code}m${text}\u001b[0m` : (text) => text;
}

export function createColors(
  env: Readonly<Record<string, string | undefined>>,
  stream: "stdout" | "stderr" = "stdout",
): ColorPalette {
  const isTty = stream === "stdout" ? process.stdout.isTTY : process.stderr.isTTY;
  const enabled = supportsColor(env, isTty);
  return {
    bold: wrap("1", enabled),
    dim: wrap("2", enabled),
    green: wrap("32", enabled),
    cyan: wrap("36", enabled),
    yellow: wrap("33", enabled),
    red: wrap("31", enabled),
  };
}
