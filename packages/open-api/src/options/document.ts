import { isRecord } from "@sunxjs/core/internal";
import { OpenApiDefinitionError } from "../errors.ts";
import type {
  DocumentContributor,
  SecurityRequirement,
  SecuritySchemeObject,
  SecuritySchemeType,
  ServerObject,
  SpecVersion,
  TagGroup,
} from "../types.ts";
import { nonEmptyString, optionalString } from "./validation.ts";

const SECURITY_TYPES = new Set<SecuritySchemeType>([
  "http",
  "apiKey",
  "oauth2",
  "openIdConnect",
  "mutualTLS",
]);

export const normalizeServers = (value: unknown): readonly ServerObject[] | undefined => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new OpenApiDefinitionError("servers must be an array.");
  const servers = value.map((entry, index): ServerObject => {
    if (!isRecord(entry)) {
      throw new OpenApiDefinitionError(`servers[${index}] must be an object.`);
    }
    const url = nonEmptyString(entry["url"], `servers[${index}].url`);
    const description = optionalString(entry["description"], `servers[${index}].description`);
    return Object.freeze({
      url,
      ...(description === undefined ? {} : { description }),
    });
  });
  return servers.length === 0 ? undefined : Object.freeze(servers);
};

export const normalizeSecuritySchemes = (
  value: unknown,
): Readonly<Record<string, SecuritySchemeObject>> | undefined => {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new OpenApiDefinitionError("securitySchemes must be an object.");
  }

  const output: Record<string, SecuritySchemeObject> = {};
  for (const [name, raw] of Object.entries(value)) {
    if (name === "")
      throw new OpenApiDefinitionError("securitySchemes keys must be non-empty strings.");
    if (!isRecord(raw)) {
      throw new OpenApiDefinitionError(`securitySchemes.${name} must be an object.`);
    }
    const type = raw["type"];
    if (typeof type !== "string" || !SECURITY_TYPES.has(type as SecuritySchemeType)) {
      throw new OpenApiDefinitionError(
        `securitySchemes.${name}.type must be one of http, apiKey, oauth2, openIdConnect, mutualTLS.`,
      );
    }
    const description = optionalString(raw["description"], `securitySchemes.${name}.description`);
    const scheme =
      type === "http" ? optionalString(raw["scheme"], `securitySchemes.${name}.scheme`) : undefined;
    const bearerFormat =
      type === "http"
        ? optionalString(raw["bearerFormat"], `securitySchemes.${name}.bearerFormat`)
        : undefined;
    const keyName =
      type === "apiKey" ? optionalString(raw["name"], `securitySchemes.${name}.name`) : undefined;
    const keyIn = type === "apiKey" ? raw["in"] : undefined;

    if (type === "http" && (scheme === undefined || scheme.trim() === "")) {
      throw new OpenApiDefinitionError(`securitySchemes.${name}.scheme is required for http.`);
    }
    if (type === "apiKey") {
      if (keyName === undefined || keyName.trim() === "") {
        throw new OpenApiDefinitionError(`securitySchemes.${name}.name is required for apiKey.`);
      }
      if (keyIn !== "header" && keyIn !== "query" && keyIn !== "cookie") {
        throw new OpenApiDefinitionError(
          `securitySchemes.${name}.in must be header, query or cookie for apiKey.`,
        );
      }
    }
    if (type === "oauth2" && !isRecord(raw["flows"])) {
      throw new OpenApiDefinitionError(`securitySchemes.${name}.flows is required for oauth2.`);
    }
    if (type === "openIdConnect") {
      nonEmptyString(raw["openIdConnectUrl"], `securitySchemes.${name}.openIdConnectUrl`);
    }

    // 仅复制当前 scheme 类型合法的专有字段，避免将 scheme/bearerFormat 泄漏到非 http 方案上
    const base = description === undefined ? {} : { description };
    if (type === "http") {
      output[name] = Object.freeze({
        type: "http" as const,
        ...base,
        scheme: scheme as string,
        ...(bearerFormat === undefined ? {} : { bearerFormat }),
      });
    } else if (type === "apiKey") {
      output[name] = Object.freeze({
        type: "apiKey" as const,
        ...base,
        in: keyIn as "header" | "query" | "cookie",
        name: keyName as string,
      });
    } else if (type === "oauth2") {
      output[name] = Object.freeze({
        type: "oauth2" as const,
        ...base,
        flows: raw["flows"] as Readonly<Record<string, unknown>>,
      });
    } else if (type === "openIdConnect") {
      output[name] = Object.freeze({
        type: "openIdConnect" as const,
        ...base,
        openIdConnectUrl: raw["openIdConnectUrl"] as string,
      });
    } else {
      output[name] = Object.freeze({
        type: "mutualTLS" as const,
        ...base,
      });
    }
  }
  return Object.keys(output).length === 0 ? undefined : Object.freeze(output);
};

export const normalizeSecurity = (
  value: unknown,
  field: string,
): readonly SecurityRequirement[] | undefined => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new OpenApiDefinitionError(`${field} must be an array.`);
  const output = value.map((requirement, index): SecurityRequirement => {
    if (!isRecord(requirement)) {
      throw new OpenApiDefinitionError(`${field}[${index}] must be an object.`);
    }
    const normalized: Record<string, readonly string[]> = {};
    for (const [name, scopes] of Object.entries(requirement)) {
      if (name === "") {
        throw new OpenApiDefinitionError(`${field}[${index}] has an empty scheme name.`);
      }
      if (!Array.isArray(scopes) || !scopes.every((scope) => typeof scope === "string")) {
        throw new OpenApiDefinitionError(`${field}[${index}].${name} must be an array of strings.`);
      }
      normalized[name] = Object.freeze([...scopes]);
    }
    return Object.freeze(normalized);
  });
  return Object.freeze(output);
};

export const normalizeTagGroups = (
  value: unknown,
  specVersion: SpecVersion,
): readonly TagGroup[] => {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value)) throw new OpenApiDefinitionError("tagGroups must be an array.");

  const groups: TagGroup[] = [];
  const groupNames = new Set<string>();
  const parentOf = new Map<string, string>();

  for (const [index, raw] of value.entries()) {
    if (!isRecord(raw)) {
      throw new OpenApiDefinitionError(`tagGroups[${index}] must be an object.`);
    }
    const name = nonEmptyString(raw["name"], `tagGroups[${index}].name`);
    if (groupNames.has(name)) {
      throw new OpenApiDefinitionError(`tagGroups contains duplicate group "${name}".`);
    }
    groupNames.add(name);

    if (!Array.isArray(raw["tags"])) {
      throw new OpenApiDefinitionError(`tagGroups[${index}].tags must be an array.`);
    }
    const tags: string[] = [];
    const own = new Set<string>();
    for (const [tagIndex, tag] of raw["tags"].entries()) {
      if (typeof tag !== "string" || tag.trim() === "") {
        throw new OpenApiDefinitionError(
          `tagGroups[${index}].tags[${tagIndex}] must be a non-empty string.`,
        );
      }
      if (own.has(tag)) {
        throw new OpenApiDefinitionError(`tagGroups[${index}] contains "${tag}" more than once.`);
      }
      own.add(tag);
      const earlier = parentOf.get(tag);
      if (earlier !== undefined) {
        throw new OpenApiDefinitionError(
          `Tag "${tag}" is in both the "${earlier}" and the "${name}" tag groups; a tag nests under one group.`,
        );
      }
      parentOf.set(tag, name);
      tags.push(tag);
    }

    const description = optionalString(raw["description"], `tagGroups[${index}].description`);
    groups.push(
      Object.freeze({
        name,
        ...(description === undefined ? {} : { description }),
        tags: Object.freeze(tags),
      }),
    );
  }

  if (specVersion === "3.2.0") {
    for (const group of groups) {
      const seen = new Set<string>([group.name]);
      for (
        let current = parentOf.get(group.name);
        current !== undefined;
        current = parentOf.get(current)
      ) {
        if (seen.has(current)) {
          throw new OpenApiDefinitionError(
            `Tag group "${current}" contains itself through ${[...seen, current].join(" > ")}.`,
          );
        }
        seen.add(current);
      }
    }
  }

  return Object.freeze(groups);
};

export const normalizeContributors = (value: unknown): readonly DocumentContributor[] => {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value)) throw new OpenApiDefinitionError("contribute must be an array.");
  for (const [index, contributor] of value.entries()) {
    if (typeof contributor === "function") continue;
    if (isRecord(contributor)) continue;
    throw new OpenApiDefinitionError(
      `contribute[${index}] must be a DocumentFragment, DocumentSource or function.`,
    );
  }
  return Object.freeze([...value] as DocumentContributor[]);
};

export const normalizeSpecVersion = (value: unknown): SpecVersion => {
  if (value === undefined) return "3.1.0";
  if (value !== "3.1.0" && value !== "3.2.0") {
    throw new OpenApiDefinitionError('specVersion must be "3.1.0" or "3.2.0".');
  }
  return value;
};
