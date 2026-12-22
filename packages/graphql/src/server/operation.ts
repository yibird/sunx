import type { DocumentNode } from "graphql";

export function detectOperationType(
  doc: DocumentNode,
  operationName?: string,
): "query" | "mutation" | "subscription" | "unknown" {
  for (const def of doc.definitions) {
    if (def.kind !== "OperationDefinition") continue;
    if (!operationName || def.name?.value === operationName) {
      return def.operation;
    }
  }
  return "unknown";
}
