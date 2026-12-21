/**
 * Base error class for `@sunxjs/cli`.
 * Callers should branch on `instanceof`, not message strings.
 */
export class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** Raised for invalid command names, options, missing arguments, or invalid enum values. */
export class CliUsageError extends CliError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, 1, options);
  }
}

/** Raised when `sunx.config.ts`, `--config`, or `--env-file` is missing or invalid. */
export class CliConfigError extends CliError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, 1, options);
  }
}

/** Raised when scaffolding or generating files fails (non-empty target, collision, unsafe path). */
export class CliScaffoldError extends CliError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, 1, options);
  }
}
