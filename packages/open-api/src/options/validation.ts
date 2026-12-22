import { OpenApiDefinitionError } from "../errors.ts";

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
