import { CliScaffoldError } from "./errors.ts";

const RESERVED_NAMES = new Set([
  "module",
  "class",
  "function",
  "default",
  "new",
  "import",
  "export",
  "return",
  "switch",
  "case",
  "void",
  "null",
  "true",
  "false",
  "var",
  "let",
  "const",
  "enum",
  "package",
  "private",
  "public",
  "protected",
  "static",
  "yield",
  "await",
  "async",
]);

const PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const SLUG_SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

/** Computes optimal string alignment (Damerau-Levenshtein) edit distance. */
function damerauLevenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i += 1) dp[i]![0] = i;
  for (let j = 0; j <= n; j += 1) dp[0]![j] = j;

  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, dp[i - 2]![j - 2]! + cost);
      }
      dp[i]![j] = best;
    }
  }
  return dp[m]![n]!;
}

/** Suggests the closest valid command/flag/schematic/choice, or `undefined` if nothing is close. */
export function suggestClosest(input: string, candidates: readonly string[]): string | undefined {
  const lower = input.toLowerCase();
  if (lower.length >= 2) {
    const prefixMatches = candidates.filter((c) => c.toLowerCase().startsWith(lower));
    if (prefixMatches.length === 1) {
      return prefixMatches[0];
    }
  }

  let best: string | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of candidates) {
    const dist = damerauLevenshtein(lower, candidate.toLowerCase());
    const maxAllowed = candidate.length <= 4 ? 1 : 2;
    if (dist <= maxAllowed && dist < bestDistance) {
      bestDistance = dist;
      best = candidate;
    }
  }
  return best;
}

/** Converts arbitrary casing (`orderItems`, `Order_Items`, `order items`) to `kebab-case`. */
export function toKebabCase(input: string): string {
  return input
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
    .replace(/[_\s]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .toLowerCase();
}

/** Converts kebab/snake/space/camel words into `PascalCase`. */
export function toPascalCase(input: string): string {
  return toKebabCase(input)
    .split("-")
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join("");
}

/** Converts kebab/snake/space/Pascal words into `camelCase`. */
export function toCamelCase(input: string): string {
  const pascal = toPascalCase(input);
  return pascal.length === 0 ? "" : pascal[0]!.toLowerCase() + pascal.slice(1);
}

/** Validates an npm package name (supports optional `@scope/name`) and returns package + folder names. */
export function parsePackageAndFolderName(rawName: string): {
  readonly packageName: string;
  readonly folderName: string;
} {
  const trimmed = rawName.trim();
  if (trimmed.length === 0) {
    throw new CliScaffoldError("Project name must not be empty.");
  }
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new CliScaffoldError(`Project name "${rawName}" contains control characters.`);
  }
  if (trimmed.includes("\\") || trimmed.includes("..")) {
    throw new CliScaffoldError(`Invalid project name "${rawName}".`);
  }
  if (!PACKAGE_NAME_RE.test(trimmed)) {
    throw new CliScaffoldError(
      `Invalid package name "${rawName}". Use lowercase letters, digits, "-", "_", ".", or "@scope/name".`,
    );
  }
  const slashIndex = trimmed.indexOf("/");
  const folderName = slashIndex === -1 ? trimmed : trimmed.slice(slashIndex + 1);
  if (folderName === "." || folderName === "..") {
    throw new CliScaffoldError(`Invalid project folder name "${folderName}".`);
  }
  return { packageName: trimmed, folderName };
}

/** Validates a schematic name path (e.g. `orders` or `admin/audit-log`) and returns normalized segments. */
export function parseSchematicName(rawName: string): {
  readonly dirSegments: readonly string[];
  readonly slug: string;
  readonly pascal: string;
  readonly camel: string;
} {
  const trimmed = rawName.trim();
  if (trimmed.length === 0) {
    throw new CliScaffoldError("Schematic name must not be empty.");
  }
  if (trimmed.includes("\\") || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new CliScaffoldError(`Invalid schematic name "${rawName}".`);
  }
  const parts = trimmed.split("/").filter(Boolean);
  if (parts.length === 0 || trimmed.startsWith("/") || trimmed.endsWith("/")) {
    throw new CliScaffoldError(`Invalid schematic name "${rawName}".`);
  }
  const kebabParts: string[] = [];
  for (const part of parts) {
    if (part === "." || part === ".." || !SLUG_SEGMENT_RE.test(part)) {
      throw new CliScaffoldError(`Invalid schematic name segment "${part}" in "${rawName}".`);
    }
    const kebab = toKebabCase(part);
    if (kebab.length === 0) {
      throw new CliScaffoldError(`Invalid schematic name segment "${part}" in "${rawName}".`);
    }
    if (RESERVED_NAMES.has(kebab)) {
      throw new CliScaffoldError(`"${part}" is a reserved word and cannot be used as a name.`);
    }
    kebabParts.push(kebab);
  }
  const slug = kebabParts[kebabParts.length - 1]!;
  const dirSegments = kebabParts.slice(0, -1);
  return {
    dirSegments,
    slug,
    pascal: toPascalCase(slug),
    camel: toCamelCase(slug),
  };
}

const INVARIABLE_WORDS = new Set([
  "cors",
  "series",
  "species",
  "news",
  "sms",
  "dns",
  "tls",
  "https",
  "ws",
  "wss",
  "oss",
]);

const IRREGULAR_SINGULARS: Readonly<Record<string, string>> = {
  cookies: "cookie",
  movies: "movie",
  zombies: "zombie",
  brownies: "brownie",
  calories: "calorie",
  goalies: "goalie",
  pies: "pie",
  ties: "tie",
  dies: "die",
  lies: "lie",
  caches: "cache",
  niches: "niche",
  avalanches: "avalanche",
  knives: "knife",
  wives: "wife",
  wolves: "wolf",
  halves: "half",
  shelves: "shelf",
  leaves: "leaf",
  loaves: "loaf",
  calves: "calf",
  thieves: "thief",
  elves: "elf",
  scarves: "scarf",
  quizzes: "quiz",
  statuses: "status",
  buses: "bus",
  aliases: "alias",
  campuses: "campus",
  bonuses: "bonus",
  viruses: "virus",
  focuses: "focus",
  canvases: "canvas",
  atlases: "atlas",
  indexes: "index",
  taxes: "tax",
  boxes: "box",
  faxes: "fax",
  prefixes: "prefix",
  suffixes: "suffix",
  matrices: "matrix",
  shoes: "shoe",
  canoes: "canoe",
};

function singularizeWord(word: string): string {
  if (word.length <= 2 || INVARIABLE_WORDS.has(word)) return word;
  const irregular = IRREGULAR_SINGULARS[word];
  if (irregular !== undefined) return irregular;
  if (/(?:ss|us|is|as)$/.test(word)) return word;
  if (/(?:ss|zz|ch|sh|x|tz)es$/.test(word) && word.length > 3) {
    return word.slice(0, -2);
  }
  if (word.endsWith("oes") && word.length > 4) {
    return word.slice(0, -2);
  }
  if (word.endsWith("ies") && word.length > 3) {
    return `${word.slice(0, -3)}y`;
  }
  if (word.endsWith("s")) {
    return word.slice(0, -1);
  }
  return word;
}

/** Simple singularization for entity/DTO class naming (e.g. `orders` -> `Order`, `categories` -> `Category`). */
export function toSingularPascal(slug: string): string {
  const lower = toKebabCase(slug);
  if (lower.length === 0) return "";
  const parts = lower.split("-").filter(Boolean);
  if (parts.length === 0) return "";
  parts[parts.length - 1] = singularizeWord(parts[parts.length - 1]!);
  return toPascalCase(parts.join("-"));
}
