export function deepEqual(actual: unknown, expected: unknown): boolean {
  if (Object.is(actual, expected)) return true;
  if (typeof actual !== typeof expected || actual === null || expected === null) return false;
  if (actual instanceof Date && expected instanceof Date) {
    return actual.getTime() === expected.getTime();
  }
  if (Array.isArray(actual) || Array.isArray(expected)) {
    if (!Array.isArray(actual) || !Array.isArray(expected) || actual.length !== expected.length) {
      return false;
    }
    for (let i = 0; i < actual.length; i++) {
      if (!deepEqual(actual[i], expected[i])) return false;
    }
    return true;
  }
  if (typeof actual === "object" && typeof expected === "object") {
    const aKeys = Object.keys(actual as Record<string, unknown>);
    const eKeys = Object.keys(expected as Record<string, unknown>);
    if (aKeys.length !== eKeys.length) return false;
    for (const key of eKeys) {
      if (!Object.hasOwn(actual as object, key)) return false;
      if (
        !deepEqual(
          (actual as Record<string, unknown>)[key],
          (expected as Record<string, unknown>)[key],
        )
      ) {
        return false;
      }
    }
    return true;
  }
  return false;
}

export function previewBody(text: string, maxLen = 240): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen)}…`;
}
