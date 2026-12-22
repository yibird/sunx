import type { OperationObject, SpecVersion, TagGroup, TagObject } from "../types.ts";
import { Warnings } from "./warnings.ts";
import type { XTagGroups, ContributedOperationInfo } from "./contracts.ts";

/** 收集路由、外部贡献操作、外部标签及 tagGroups 成员，按规范版本输出 3.1 `x-tagGroups` 或 3.2 `parent`。 */
export const buildTagGroups = (
  operations: readonly OperationObject[],
  contributedOperations: readonly ContributedOperationInfo[],
  contributedTags: ReadonlyMap<string, TagObject>,
  groups: readonly TagGroup[],
  specVersion: SpecVersion,
  warnings: Warnings,
): { readonly tags: readonly TagObject[]; readonly xTagGroups?: XTagGroups } => {
  const names = new Set<string>();
  const parentOf = new Map<string, string>();
  const groupByName = new Map<string, TagGroup>();

  for (const operation of operations) {
    for (const tag of operation.tags ?? []) names.add(tag);
  }
  for (const operation of contributedOperations) {
    for (const tag of operation.tags) names.add(tag);
  }
  for (const name of contributedTags.keys()) names.add(name);
  for (const group of groups) {
    groupByName.set(group.name, group);
    for (const tag of group.tags) {
      names.add(tag);
      parentOf.set(tag, group.name);
    }
    if (specVersion === "3.2.0") names.add(group.name);
  }

  const tags = [...names]
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    .map((name): TagObject => {
      const contributed = contributedTags.get(name);
      const group = groupByName.get(name);
      const description =
        specVersion === "3.2.0" && group?.description !== undefined
          ? group.description
          : contributed?.description;
      const parent =
        specVersion === "3.2.0" ? (parentOf.get(name) ?? contributed?.parent) : undefined;
      return {
        name,
        ...(description === undefined ? {} : { description }),
        ...(parent === undefined ? {} : { parent }),
      };
    });

  if (specVersion === "3.1.0" && groups.length > 0) {
    const grouped = new Set(groups.flatMap((group) => group.tags));
    const loose = tags.filter((tag) => !grouped.has(tag.name));
    if (loose.length > 0) {
      warnings.add(
        `Tag(s) in no tag group, which Scalar and Redoc hide under x-tagGroups: ` +
          loose.map((tag) => tag.name).join(", "),
      );
    }
  }

  return {
    tags,
    ...(specVersion === "3.1.0" && groups.length > 0
      ? { xTagGroups: groups.map(({ name, tags: members }) => ({ name, tags: members })) }
      : {}),
  };
};
