import {
  readModuleDefinition,
  type DynamicModule,
  type ModuleDefinition,
  type ModuleInput,
} from "@sunxjs/core";
import { controllersFromModules } from "@sunxjs/http";
import { OpenApiDefinitionError } from "../errors.ts";
import type { ControllerClass, OpenApiControllerEntry } from "./types.ts";
import { isPlainObject } from "./validation.ts";
import { normalizeBooleanOption } from "./mount.ts";

const isControllerClass = (value: unknown): value is ControllerClass =>
  typeof value === "function" && typeof value.prototype === "object";

/**
 * 规范化并校验 `controllers` 数组：同时接受裸 Controller 类（如 `[UsersController]`）
 * 与完整条目对象（`{ controller, module? }`），非法元素立即抛出 `OpenApiDefinitionError`。
 */
const normalizeControllers = (value: unknown): readonly OpenApiControllerEntry[] => {
  if (!Array.isArray(value)) throw new OpenApiDefinitionError("controllers must be an array.");
  return Object.freeze(
    value.map((entry, index): OpenApiControllerEntry => {
      if (isControllerClass(entry)) {
        return Object.freeze({ controller: entry });
      }
      if (!isPlainObject(entry)) {
        throw new OpenApiDefinitionError(
          `controllers[${index}] must be a controller class or { controller, module? } entry.`,
        );
      }
      const controller = entry["controller"];
      if (!isControllerClass(controller)) {
        throw new OpenApiDefinitionError(
          `controllers[${index}].controller must be a controller class.`,
        );
      }
      const mod = entry["module"];
      if (mod !== undefined && typeof mod !== "function" && !isPlainObject(mod)) {
        throw new OpenApiDefinitionError(
          `controllers[${index}].module must be a module definition or @Module class.`,
        );
      }
      return entry as unknown as OpenApiControllerEntry;
    }),
  );
};

const normalizeModules = (value: unknown): readonly ModuleInput[] => {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value)) throw new OpenApiDefinitionError("modules must be an array.");
  return Object.freeze(
    value.map((entry, index) => {
      try {
        readModuleDefinition(entry as ModuleInput);
      } catch (cause) {
        throw new OpenApiDefinitionError(
          `modules[${index}] must be a module definition or a class decorated with @Module.`,
          { cause },
        );
      }
      return entry as ModuleInput;
    }),
  );
};

const tryReadModuleDefinition = (input: ModuleInput): ModuleDefinition | undefined => {
  try {
    return readModuleDefinition(input);
  } catch {
    return undefined;
  }
};

/** 递归展开模块的 `imports` 依赖子图（含 `DynamicModule.module` 基础模块），保留顺序并防止循环依赖死循环。 */
const expandModules = (
  modules: readonly ModuleInput[],
  recursive: boolean,
): readonly ModuleInput[] => {
  if (!recursive || modules.length === 0) return modules;

  const expanded: ModuleInput[] = [];
  const visited = new Set<ModuleInput>();

  const visit = (current: ModuleInput): void => {
    if (visited.has(current)) return;
    visited.add(current);
    expanded.push(current);

    const definition = tryReadModuleDefinition(current);
    if (definition === undefined) return;

    const base = (definition as Partial<DynamicModule>).module;
    const baseDef = base === undefined ? undefined : tryReadModuleDefinition(base);
    if (baseDef?.imports !== undefined) {
      for (const imported of baseDef.imports) visit(imported);
    }

    if (definition.imports !== undefined) {
      for (const imported of definition.imports) visit(imported);
    }
  };

  for (const mod of modules) visit(mod);
  return Object.freeze(expanded);
};

/** 按 Controller 类本身去重，并在先到条目省略 `module` 时用后续条目的模块信息补全。 */
export const deduplicateControllers = (
  entries: readonly OpenApiControllerEntry[],
): readonly OpenApiControllerEntry[] => {
  const indexByController = new Map<ControllerClass, number>();
  const merged: OpenApiControllerEntry[] = [];
  for (const entry of entries) {
    const existingIndex = indexByController.get(entry.controller);
    if (existingIndex !== undefined) {
      if (merged[existingIndex]?.module === undefined && entry.module !== undefined) {
        merged[existingIndex] = entry;
      }
      continue;
    }
    indexByController.set(entry.controller, merged.length);
    merged.push(entry);
  }
  return Object.freeze(merged);
};

/**
 * 合并显式 `controllers` 与 `modules` 自动发现结果，并按 Controller 类本身去重：
 * 即使显式条目省略了 `module`，也不会与模块扫描结果重复注册，且会补全诊断用模块信息。
 */
const mergeControllers = (
  explicit: readonly OpenApiControllerEntry[],
  modules: readonly ModuleInput[],
  recursive: boolean,
): readonly OpenApiControllerEntry[] => {
  const targetModules = expandModules(modules, recursive);
  const discovered = controllersFromModules(targetModules).filter(
    (entry): entry is OpenApiControllerEntry => typeof entry.controller === "function",
  );
  return deduplicateControllers([...explicit, ...discovered]);
};

/** 解析并合并 `controllers` 与 `modules` 声明，供模块接线与无容器生成器共用。 */
export const resolveControllers = (
  controllers: unknown,
  modules: unknown,
  recursive: unknown = true,
): readonly OpenApiControllerEntry[] =>
  mergeControllers(
    controllers === undefined ? Object.freeze([]) : normalizeControllers(controllers),
    normalizeModules(modules),
    normalizeBooleanOption(recursive, "recursive", true),
  );
