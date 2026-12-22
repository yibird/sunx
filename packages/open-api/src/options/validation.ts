import { OpenApiDefinitionError } from "../errors.ts";

export const isPlainObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const nonEmptyString = (value: unknown, field: string): string => {
  if (typeof value !== "string" || value.trim() === "") {
    throw new OpenApiDefinitionError(`${field} must be a non-empty string.`);
  }
  return value;
};

export const optionalString = (value: unknown, field: string): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new OpenApiDefinitionError(`${field} must be a string.`);
  return value;
};
