import type { ModuleRegistry } from "@sunxjs/core";
import type { DataSourceOptions, EntityTarget } from "typeorm";
import type { ClassConstructor } from "./options.ts";
import { isArray } from "@sunxjs/core/internal";

export const featureMarkers = new WeakMap<
  Function,
  { readonly dataSource: string; readonly entities: readonly EntityTarget<any>[] }
>();

export function mergeEntities(
  configured: DataSourceOptions["entities"],
  discovered: readonly EntityTarget<any>[],
): DataSourceOptions["entities"] {
  if (discovered.length === 0) return configured;
  const list: any[] = [];
  const seen = new Set<unknown>();
  const add = (item: unknown) => {
    if (seen.has(item)) return;
    seen.add(item);
    list.push(item);
  };
  if (isArray(configured)) {
    for (const item of configured) add(item);
  } else if (configured && typeof configured === "object") {
    for (const item of Object.values(configured)) add(item);
  }
  for (const item of discovered) add(item);
  return list;
}

export function collectFeatureEntities(
  registry: ModuleRegistry,
  dataSourceName: string,
): readonly EntityTarget<any>[] {
  const entities: EntityTarget<any>[] = [];
  const seen = new Set<unknown>();
  for (const descriptor of registry.classProviders()) {
    const marker = featureMarkers.get(descriptor.ctor);
    if (!marker || marker.dataSource !== dataSourceName) continue;
    for (const entity of marker.entities) {
      if (seen.has(entity)) continue;
      seen.add(entity);
      entities.push(entity);
    }
  }
  return entities;
}

export function createMarkerClass(label: string): ClassConstructor<object> {
  const Marker = class {};
  Object.defineProperty(Marker, "name", { value: label });
  Object.defineProperty(Marker, "inject", { value: Object.freeze([]), enumerable: false });
  return Marker as ClassConstructor<object>;
}
