import { isRecord } from "@sunxjs/core/internal";
import type { InjectionToken } from "@sunxjs/core";
import { OpenApiDefinitionError } from "../errors.ts";
import type { DocumentInfo } from "../types.ts";
import type {
  OpenApiOptions,
  OpenApiAsyncOptions,
  ResolvedDocumentInfo,
  ResolvedOpenApiOptions,
  ResolvedOpenApiAsyncOptions,
} from "./types.ts";
import { nonEmptyString, optionalString } from "./validation.ts";
import {
  normalizeServers,
  normalizeSecuritySchemes,
  normalizeSecurity,
  normalizeTagGroups,
  normalizeContributors,
  normalizeSpecVersion,
} from "./document.ts";
import {
  normalizeRoutePrefix,
  normalizeBooleanOption,
  resolveMounts,
  assertRenderer,
  resolveAuthorize,
} from "./mount.ts";
import { resolveControllers } from "./controllers.ts";

/**
 * 校验文档信息。forRoot 与 forRootAsync 的工厂结果共用同一套规则。
 */
export function resolveDocumentInfo(info: DocumentInfo): ResolvedDocumentInfo {
  if (!isRecord(info)) {
    throw new OpenApiDefinitionError("document info must be an object.");
  }
  const title = nonEmptyString(info.title, "title");
  const version = nonEmptyString(info.version, "version");
  const description = optionalString(info.description, "description");
  const servers = normalizeServers(info.servers);
  const specVersion = normalizeSpecVersion(info.specVersion);
  const tagGroups = normalizeTagGroups(info.tagGroups, specVersion);
  const security = normalizeSecurity(info.security, "security");
  const securitySchemes = normalizeSecuritySchemes(info.securitySchemes);
  const contribute = normalizeContributors(info.contribute);

  return Object.freeze({
    title,
    version,
    ...(description === undefined ? {} : { description }),
    ...(servers === undefined ? {} : { servers }),
    specVersion,
    tagGroups,
    ...(security === undefined ? {} : { security }),
    ...(securitySchemes === undefined ? {} : { securitySchemes }),
    contribute,
  });
}

/**
 * 校验并规范化同步模块配置。挂载路径在这里固定，文档 Controller 才能在类定义时写入装饰器。
 */
export function resolveOpenApiOptions(options: OpenApiOptions): ResolvedOpenApiOptions {
  if (!isRecord(options)) {
    throw new OpenApiDefinitionError("OpenApiModule.forRoot() requires an options object.");
  }

  const info = resolveDocumentInfo(options);
  const controllers = resolveControllers(options.controllers, options.modules, options.recursive);
  const autoDiscover = normalizeBooleanOption(
    options.autoDiscover,
    "autoDiscover",
    options.controllers === undefined && options.modules === undefined,
  );
  const prefix = normalizeRoutePrefix(options.prefix);
  const renderer = options.renderer === undefined ? undefined : assertRenderer(options.renderer);
  const authorize = resolveAuthorize(options.authorize);
  const mounts = resolveMounts(options, renderer);

  return Object.freeze({
    ...info,
    controllers,
    autoDiscover,
    prefix,
    ...mounts,
    renderer,
    authorize,
  });
}

/**
 * 校验异步配置的静态部分。文档信息与 authorize 在工厂执行后由 resolveDocumentInfo 校验。
 */
export function resolveOpenApiAsyncOptions<const D extends readonly InjectionToken[]>(
  options: OpenApiAsyncOptions<D>,
): ResolvedOpenApiAsyncOptions<D> {
  if (!isRecord(options)) {
    throw new OpenApiDefinitionError("OpenApiModule.forRootAsync() requires an options object.");
  }
  const controllers = resolveControllers(options.controllers, options.modules, options.recursive);
  const autoDiscover = normalizeBooleanOption(
    options.autoDiscover,
    "autoDiscover",
    options.controllers === undefined && options.modules === undefined,
  );
  const prefix = normalizeRoutePrefix(options.prefix);
  const renderer = options.renderer === undefined ? undefined : assertRenderer(options.renderer);
  const mounts = resolveMounts(options, renderer);

  const imports =
    options.imports === undefined
      ? Object.freeze([])
      : Array.isArray(options.imports)
        ? Object.freeze([...options.imports])
        : (() => {
            throw new OpenApiDefinitionError("imports must be an array.");
          })();

  const inject: D =
    options.inject === undefined
      ? (Object.freeze([]) as unknown as D)
      : Array.isArray(options.inject)
        ? (Object.freeze([...options.inject]) as unknown as D)
        : (() => {
            throw new OpenApiDefinitionError("inject must be an array.");
          })();

  if (typeof options.useFactory !== "function") {
    throw new OpenApiDefinitionError("useFactory must be a function.");
  }
  if ((inject as readonly unknown[]).length < options.useFactory.length) {
    throw new OpenApiDefinitionError(
      `useFactory expects ${options.useFactory.length} argument(s) but inject has ${(inject as readonly unknown[]).length}.`,
    );
  }

  return Object.freeze({
    controllers,
    autoDiscover,
    prefix,
    ...mounts,
    renderer,
    imports,
    inject,
    useFactory: options.useFactory,
  });
}
