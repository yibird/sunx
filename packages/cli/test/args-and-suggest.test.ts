import { expect, test } from "bun:test";
import { createProcessIo, runCli } from "../index.ts";
import { assertEnumChoice, expandShortFlags, readFlagValue } from "../src/args.ts";
import { CliScaffoldError, CliUsageError } from "../src/errors.ts";
import {
  parsePackageAndFolderName,
  parseSchematicName,
  suggestClosest,
  toCamelCase,
  toKebabCase,
  toPascalCase,
  toSingularPascal,
} from "../src/suggest.ts";

function captureIo(cwd = process.cwd()) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io = createProcessIo({
    cwd,
    env: { NO_COLOR: "1" },
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
  });
  return { io, stdout, stderr };
}

test("suggestClosest returns prefix and Damerau-Levenshtein hints", () => {
  expect(suggestClosest("genrate", ["new", "generate", "start", "build"])).toBe("generate");
  expect(suggestClosest("--dry", ["--dry-run", "--skip-git", "--skip-install"])).toBe("--dry-run");
  expect(suggestClosest("nw", ["new", "generate", "start"])).toBe("new");
  expect(suggestClosest("zzzzzzz", ["new", "generate", "start"])).toBeUndefined();
});

test("casing, package name, and schematic name validators behave strictly", () => {
  expect(toKebabCase("OrderItems")).toBe("order-items");
  expect(toPascalCase("audit_log")).toBe("AuditLog");
  expect(toCamelCase("audit-log")).toBe("auditLog");
  expect(toSingularPascal("orders")).toBe("Order");
  expect(toSingularPascal("categories")).toBe("Category");
  expect(toSingularPascal("boxes")).toBe("Box");
  expect(toSingularPascal("status")).toBe("Status");
  expect(toSingularPascal("cors")).toBe("Cors");
  expect(toSingularPascal("bus")).toBe("Bus");
  expect(toSingularPascal("series")).toBe("Series");
  expect(toSingularPascal("auth")).toBe("Auth");
  expect(toSingularPascal("responses")).toBe("Response");
  expect(toSingularPascal("courses")).toBe("Course");
  expect(toSingularPascal("databases")).toBe("Database");
  expect(toSingularPascal("cookies")).toBe("Cookie");
  expect(toSingularPascal("movies")).toBe("Movie");
  expect(toSingularPascal("statuses")).toBe("Status");
  expect(toSingularPascal("addresses")).toBe("Address");
  expect(toSingularPascal("knives")).toBe("Knife");
  expect(toSingularPascal("heroes")).toBe("Hero");
  expect(toSingularPascal("batches")).toBe("Batch");
  expect(toSingularPascal("hashes")).toBe("Hash");
  expect(toSingularPascal("quizzes")).toBe("Quiz");
  expect(toSingularPascal("caches")).toBe("Cache");
  expect(toSingularPascal("api-responses")).toBe("ApiResponse");
  expect(toSingularPascal("order-statuses")).toBe("OrderStatus");

  expect(parsePackageAndFolderName("shop")).toEqual({ packageName: "shop", folderName: "shop" });
  expect(parsePackageAndFolderName("@acme/shop")).toEqual({
    packageName: "@acme/shop",
    folderName: "shop",
  });
  expect(() => parsePackageAndFolderName("")).toThrow(CliScaffoldError);
  expect(() => parsePackageAndFolderName("../evil")).toThrow(CliScaffoldError);
  expect(() => parsePackageAndFolderName("UPPER")).toThrow(CliScaffoldError);

  expect(parseSchematicName("admin/auditLog")).toEqual({
    dirSegments: ["admin"],
    slug: "audit-log",
    pascal: "AuditLog",
    camel: "auditLog",
  });
  expect(() => parseSchematicName("module")).toThrow(CliScaffoldError);
  expect(() => parseSchematicName("class")).toThrow(CliScaffoldError);
  expect(() => parseSchematicName("../escape")).toThrow(CliScaffoldError);
});

test("flag helpers expand short booleans and reject missing values or bad choices", () => {
  expect(expandShortFlags(["-sgd", "shop", "--", "-xyz"], new Set(["p"]))).toEqual([
    "-s",
    "-g",
    "-d",
    "shop",
    "--",
    "-xyz",
  ]);
  expect(readFlagValue(["--outdir=dist"], 0, "--outdir")).toEqual({ value: "dist", nextIndex: 0 });
  expect(readFlagValue(["--outdir", "dist"], 0, "--outdir")).toEqual({
    value: "dist",
    nextIndex: 1,
  });
  expect(() => readFlagValue(["--outdir"], 0, "--outdir")).toThrow(CliUsageError);
  expect(() => readFlagValue(["--outdir", "--minify"], 0, "--outdir")).toThrow(CliUsageError);
  expect(() => assertEnumChoice("--package-manager", "pnpn", ["bun", "pnpm", "npm"])).toThrow(
    'Did you mean "pnpm"?',
  );
});

test("runCli provides helpful suggestions and exit codes for unknown commands/flags/schematics", async () => {
  const help = captureIo();
  expect(await runCli(["--help"], help.io)).toBe(0);
  expect(help.stdout.join("\n")).toContain("Usage: sunx");

  const ver = captureIo();
  expect(await runCli(["-v"], ver.io)).toBe(0);
  expect(ver.stdout[0]).toMatch(/^\d+\.\d+\.\d+/);

  const badCmd = captureIo();
  expect(await runCli(["nw", "shop"], badCmd.io)).toBe(1);
  expect(badCmd.stderr.join("\n")).toContain('Did you mean "new"?');

  const badFlag = captureIo();
  expect(await runCli(["start", "--watc"], badFlag.io)).toBe(1);
  expect(badFlag.stderr.join("\n")).toContain('Did you mean "--watch"?');

  const badSchematic = captureIo();
  expect(await runCli(["g", "contoller", "cats"], badSchematic.io)).toBe(1);
  expect(badSchematic.stderr.join("\n")).toContain('Did you mean "controller"?');

  const badPm = captureIo();
  expect(await runCli(["new", "shop", "--package-manager=pnpn"], badPm.io)).toBe(1);
  expect(badPm.stderr.join("\n")).toContain('Did you mean "pnpm"?');
});
