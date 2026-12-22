// @sunxjs/transform-ignore
import type { DependencyGraphSnapshot, ProviderNode } from "../../diagnostics.ts";
import type { CompiledGraph } from "../../module/graph.ts";
import { getTokenName } from "../../token.ts";

/** 生成深度冻结的依赖图只读快照，合并编译期静态边与构造期 `inject()` 动态边。 */
export function buildDependencyGraphSnapshot(
  graph: CompiledGraph,
  dynamicEdges: readonly { readonly from: string; readonly to: string }[] | undefined,
): DependencyGraphSnapshot {
  const edges: Array<{ readonly from: string; readonly to: string }> = [];
  for (let i = 0; i < graph.order.length; i++) {
    const provider = graph.order[i]!;
    for (let j = 0; j < provider.dependencies.length; j++) {
      const dependency = provider.dependencies[j];
      if (dependency) {
        edges.push(Object.freeze({ from: provider.name, to: dependency.name }));
      }
    }
  }
  if (dynamicEdges !== undefined && dynamicEdges.length > 0) {
    const seen = new Set<string>();
    for (const edge of edges) {
      seen.add(`${edge.from}\0${edge.to}`);
    }
    for (const edge of dynamicEdges) {
      const key = `${edge.from}\0${edge.to}`;
      if (!seen.has(key)) {
        seen.add(key);
        edges.push(Object.freeze({ from: edge.from, to: edge.to }));
      }
    }
  }
  const modulesSnapshot = new Array(graph.modules.length);
  for (let i = 0; i < graph.modules.length; i++) {
    const mod = graph.modules[i]!;
    const importNames = new Array<string>(mod.imports.length);
    for (let j = 0; j < mod.imports.length; j++) importNames[j] = mod.imports[j]!.name;
    modulesSnapshot[i] = Object.freeze({
      name: mod.name,
      imports: Object.freeze(importNames),
      ...(mod.global ? { global: true } : {}),
    });
  }
  const providersSnapshot = new Array<ProviderNode>(graph.order.length);
  for (let i = 0; i < graph.order.length; i++) {
    const provider = graph.order[i]!;
    const providerKind: ProviderNode["kind"] =
      provider.recipe.kind === "create" ? provider.recipe.from : provider.recipe.kind;
    providersSnapshot[i] = Object.freeze({
      token: getTokenName(provider.token),
      module: provider.module.name,
      scope: provider.scope,
      kind: providerKind,
    });
  }
  return Object.freeze({
    modules: Object.freeze(modulesSnapshot),
    providers: Object.freeze(providersSnapshot),
    edges: Object.freeze(edges),
  });
}
