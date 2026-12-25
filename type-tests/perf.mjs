import assert from "node:assert/strict";
import { join } from "node:path";
import { API } from "typescript/sync";

function median(xs) {
  if (xs.some((v) => v === null)) return "n/a";
  const sorted = xs.toSorted((a, b) => a - b);
  return (sorted[Math.floor(xs.length / 2)] + sorted[Math.floor((xs.length - 1) / 2)]) / 2;
}
const imports = `import { defineController, type RouteParams } from "@sunxjs/http";
import { z } from "zod";
const spec = { query: z.object({ page: z.coerce.number(), filter: z.string().optional() }) };
`;
function source(n, options = "", distinct = false) {
  const lines = Array.from({ length: n }, (_, i) => {
    const id = distinct ? `id${i}` : "id";
    return `r.get("/v${i}/:team/users/:${id}", ${options ? `${options}, ` : ""}ctx => ({ id: ctx.params.${id}, team: ctx.params.team, page: ${options ? "ctx.query.page" : 'ctx.query.get("page")'} }));`;
  });
  return `${imports}defineController(r => {\n${lines.join("\n")}\n});`;
}

function completion(dir, sourceText) {
  const file = join(dir, "scale.ts").replaceAll("\\", "/");
  const api = new API({ cwd: dir });
  try {
    const snapshot = api.createSnapshot({ openFiles: [file] });
    const project = snapshot.operation.openedFiles[0].project;
    assert.ok(project.configFileName?.endsWith("tsconfig.json"));
    for (const [suffix, keys] of [
      ["params.", ["id", "team"]],
      ["query.", ["filter?", "page"]],
    ]) {
      const pos = sourceText.lastIndexOf(suffix) + suffix.length;
      const times = [];
      for (let i = 0; i < 11; i++) {
        const begin = performance.now();
        const result = project.languageService.getCompletionsAtPosition(file, pos);
        times.push(performance.now() - begin);
        assert.deepEqual(result.entries.map((x) => x.name).sort(), keys);
      }
      console.log(
        suffix,
        keys,
        "first ms",
        times[0].toFixed(2),
        "warm median ms",
        median(times.slice(1)).toFixed(2),
      );
    }
    snapshot.dispose();
  } finally {
    api.close();
  }
}

export function measure({ dir, write, compiler, registry }) {
  const config = {
    extends: "./tsconfig.json",
    include: ["scale.ts"],
    compilerOptions: { skipLibCheck: true },
  };
  write("scale.json", JSON.stringify(config));
  const cases = {
    empty: "export {};",
    imports,
    raw100: source(100),
    zod100: source(100, "spec"),
    raw1000: source(1000),
    zod1000: source(1000, "spec"),
    distinct1000: source(1000, "spec", true),
    validate200: source(
      200,
      '{query:spec.query, responseMode:"validate", response:z.object({id:z.string()})}',
    ),
  };
  const rows = [];
  function compile(text) {
    write("scale.ts", text);
    return compiler("-p", "scale.json", "--extendedDiagnostics");
  }
  for (let round = 0; round < 3; round++) {
    const order = Object.keys(cases);
    for (const key of order.slice(round * 2).concat(order.slice(0, round * 2))) {
      const { text, code } = compile(cases[key]);
      assert.equal(code, 0, text);
      const values = ["Types", "Instantiations", "Memory used", "Check time", "Total time"].map(
        (field) => {
          const match = text.match(new RegExp(`^${field}:\\s+([\\d.]+)`, "m"));
          if (!match && field === "Check time" && key === "empty") return null;
          assert.ok(match, text);
          return Number(match[1]);
        },
      );
      rows.push({ key, values });
      console.log("sample", round + 1, key, ...values);
    }
  }
  console.log("median: types, instantiations, memory K, check s, total s");
  for (const key of Object.keys(cases)) {
    const samples = rows.filter((row) => row.key === key);
    console.log(
      key,
      ...samples[0].values.map((_, i) => median(samples.map((row) => row.values[i]))),
    );
  }
  for (const n of [8, 16, 24, 32, 33, 40, 48, 64]) {
    const path = Array.from({ length: n }, (_, i) => `/:p${i}`).join("");
    const result = compile(
      `${imports}type P = RouteParams<"${path}">; declare const p: P;
       const first: string = p.p0; const last: string = p.p${n - 1};
       const closed: string extends keyof P ? false : true = true;`,
    );
    console.log("depth", n, result.code === 0 ? "OK" : result.text.split(/\r?\n/)[0]);
    if (registry && result.code !== 0) assert.match(result.text, /TS(?:2589|5114)/);
    else assert.equal(result.code, 0, result.text);
  }
  for (const n of [100, 1000]) {
    const paths = Array.from({ length: n }, (_, i) => `"/g${i}/:p${i}"`).join(" | ");
    const result = compile(
      `${imports}type Params = RouteParams<${paths}>; type Fields<T> = T extends unknown ? keyof T : never; const key: Fields<Params> = "p${n - 1}";`,
    );
    assert.equal(result.code, 0, result.text);
    console.log("union", n, result.text.match(/Instantiations:\s+\d+/)[0]);
  }
  write(
    "tsconfig.json",
    JSON.stringify({
      include: ["scale.ts"],
      compilerOptions: {
        target: "ESNext",
        lib: ["ESNext"],
        types: ["bun"],
        module: "Preserve",
        moduleResolution: "Bundler",
        strict: true,
        noUncheckedIndexedAccess: true,
        skipLibCheck: true,
        noEmit: true,
      },
    }),
  );
  for (const n of [100, 1000]) {
    console.log("TS language service routes", n);
    const text = cases[`zod${n}`];
    write("scale.ts", text);
    completion(dir, text);
  }
}
