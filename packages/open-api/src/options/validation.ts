import { OpenApiDefinitionError } from "../errors.ts";
import { isString } from "@sunxjs/core/internal";

export const nonEmptyString = (value: unknown, field: string): string => {
  if (!isString(value) || value.trim() === "") {
    throw new OpenApiDefinitionError(`${field} must be a non-empty string.`);
  }
  return value;
};

export const optionalString = (value: unknown, field: string): string | undefined => {
  if (value === undefined) return undefined;
  if (!isString(value)) throw new OpenApiDefinitionError(`${field} must be a string.`);
  return value;
};
