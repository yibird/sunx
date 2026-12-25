import assert from "node:assert/strict";
import { join } from "node:path";
import * as ts from "typescript";

const root = import.meta.dir;
const path = join(root, "contracts.ts").replaceAll("\\", "/");
const source = await Bun.file(path).text();
const config = ts.readConfigFile(join(root, "tsconfig.json"), ts.sys.readFile);
const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
let text = source;
let version = 1;
const isFixture = (file: string) => file.replaceAll("\\", "/").toLowerCase() === path.toLowerCase();
const service = ts.createLanguageService({
  ...ts.sys,
  useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
  getCompilationSettings: () => options,
  getCurrentDirectory: () => root,
  getScriptFileNames: () => [path],
  getScriptVersion: (file) => (isFixture(file) ? String(version) : "0"),
  getDefaultLibFileName: ts.getDefaultLibFilePath,
  getScriptSnapshot(file) {
    const data = isFixture(file) ? text : ts.sys.readFile(file);
    return data === undefined ? undefined : ts.ScriptSnapshot.fromString(data);
  },
});
console.log(`Language Service ${ts.version}`);
for (const expression of [
  "ctx.params.id",
  "ctx.body.count",
  "ctx.query.page",
  "ctx.params.typo",
  "ctx.get(actor)",
]) {
  const pos = source.indexOf(expression) + expression.lastIndexOf(".") + 1;
  const completion = service.getCompletionsAtPosition(path, pos, {});
  const info = service.getQuickInfoAtPosition(path, pos + 1);
  console.log(
    expression,
    completion?.entries.map((e) => e.name).join(","),
    ts.displayPartsToString(info?.displayParts),
  );
}
function diagnostics() {
  return [...service.getSyntacticDiagnostics(path), ...service.getSemanticDiagnostics(path)].map(
    (d) => {
      const line = d.file!.getLineAndCharacterOfPosition(d.start!).line + 1;
      const message = ts.flattenDiagnosticMessageText(d.messageText, " ");
      return { line, code: d.code, message };
    },
  );
}
const baseline = diagnostics();
console.log("With directives:", baseline);
text = source.replaceAll("@ts-expect-error", "expected");
version++;
const raw = diagnostics();
console.log("Without directives:", raw.length);
for (const d of raw) console.log(d.line, `TS${d.code}`, d.message.slice(0, 100));
service.dispose();
assert.deepEqual(baseline, []);
const targets = source
  .split("\n")
  .flatMap((line, i) => (line.includes("@ts-expect-error") ? [i + 2] : []));
assert.deepEqual([...new Set(raw.map((d) => d.line))], targets);
