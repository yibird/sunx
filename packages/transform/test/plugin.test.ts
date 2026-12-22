import { expect, spyOn, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createTransformPlugin } from "@sunxjs/transform";
import { transformSource } from "../src/transform.ts";
import { tryFastZeroDepTransform } from "../src/fast-path.ts";

const key = Symbol.for("sunx:deps");

test("the public preload registers the transform plugin once", async () => {
  // preload 只在模块首次求值时注册。隔离这一项缓存，重复运行也不会遗留全局钩子。
  const entry = require.resolve("@sunxjs/transform/preload");
  const previous = require.cache[entry];
  const register = spyOn(Bun, "plugin").mockReturnValue(undefined);
  try {
    delete require.cache[entry];
    await import("@sunxjs/transform/preload");
    await import("@sunxjs/transform/preload");
    expect(register).toHaveBeenCalledTimes(1);
    expect(register.mock.calls[0]?.[0]).toMatchObject({
      name: "@sunxjs/transform",
      setup: expect.any(Function),
    });
  } finally {
    register.mockRestore();
    if (previous) require.cache[entry] = previous;
    else delete require.cache[entry];
  }
});

test("a TSX build keeps working JSX and adds metadata to the named class", async () => {
  const result = await Bun.build({
    target: "bun",
    entrypoints: [join(import.meta.dir, "../examples/plugin-fixture.tsx")],
    plugins: [createTransformPlugin({ include: /plugin-fixture\.tsx$/ })],
  });
  expect(result.success).toBe(true);
  const source = await result.outputs[0]!.text();
  const { PluginFixture } = await import(
    `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`
  );
  expect(PluginFixture[key]()).toEqual({ version: 1, dependencies: [] });
  expect(new PluginFixture().render()).toBe("from JSX");
});

test("build filters are repeatable and skipped files reach the next loader", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sunx-plugin-"));
  const included = [
    "selected-one.ts",
    "selected-two.mts",
    "selected-three.cts",
    "not_node_modules/selected-local.ts",
  ];
  const excluded = [
    "other.ts",
    "selected-skip.ts",
    "node_modules/pkg/selected-vendor.ts",
    "selected-a.d.ts",
    "selected-b.d.mts",
    "selected-c.d.cts",
    "selected-js.js",
  ];
  const fallback: string[] = [];
  const include = /selected/gy,
    exclude = /skip/g;
  include.lastIndex = 2;
  exclude.lastIndex = 1;
  try {
    const files = [...included, ...excluded].map((name) => join(dir, name));
    for (const file of files) {
      await mkdir(dirname(file), { recursive: true });
      await Bun.write(
        file,
        file.includes(".d.") ? "export declare class Service {}" : "export class Service {}",
      );
    }
    const result = await Bun.build({
      target: "bun",
      entrypoints: files,
      plugins: [
        createTransformPlugin({ include, exclude }),
        {
          name: "fallback",
          setup(builder) {
            builder.onLoad({ filter: /\.(?:[cm]?ts|js)$/ }, ({ path }) => {
              fallback.push(basename(path));
              return { contents: "export const skipped = true;", loader: "js" };
            });
          },
        },
      ],
    });
    expect(result.success).toBe(true);
    expect(fallback.sort()).toEqual(excluded.map((p) => basename(p)).sort());
    const outputs = await Promise.all(result.outputs.map((artifact) => artifact.text()));
    expect(outputs.filter((text) => text.includes("sunx:deps"))).toHaveLength(included.length);
    expect(include.lastIndex).toBe(2);
    expect(exclude.lastIndex).toBe(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("plugin fast-paths files without classes and ignores virtual module namespaces", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sunx-plugin-fast-"));
  const plainFile = join(dir, "plain.ts");
  const entryFile = join(dir, "entry.ts");
  try {
    await Bun.write(plainFile, `export const answer: number = 42;\n`);
    await Bun.write(
      entryFile,
      `import { answer } from "./plain.ts";\nimport { virtualValue } from "virtual:demo.ts";\nexport const total = answer + virtualValue;\n`,
    );
    const result = await Bun.build({
      target: "bun",
      entrypoints: [entryFile],
      plugins: [
        createTransformPlugin(),
        {
          name: "virtual-provider",
          setup(builder) {
            builder.onResolve({ filter: /^virtual:/ }, ({ path }) => ({
              path,
              namespace: "virtual",
            }));
            builder.onLoad({ filter: /.*/, namespace: "virtual" }, () => ({
              contents: `export const virtualValue = 8;`,
              loader: "ts",
            }));
          },
        },
      ],
    });
    expect(result.success).toBe(true);
    const code = await result.outputs[0]!.text();
    const mod = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
    expect(mod.total).toBe(50);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("files starting with the ignore directive are passed through untouched", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sunx-plugin-ignore-"));
  const ignored = join(dir, "ignored.ts");
  const transformed = join(dir, "transformed.ts");
  try {
    const body = `export class Dep {}\nexport class Service { constructor(readonly dep: Dep) {} }\n`;
    await Bun.write(ignored, `// @sunxjs/transform-ignore\n${body}`);
    await Bun.write(transformed, body);
    const build = (entry: string) =>
      Bun.build({ target: "bun", entrypoints: [entry], plugins: [createTransformPlugin()] });
    const [a, b] = await Promise.all([build(ignored), build(transformed)]);
    expect(a.success && b.success).toBe(true);
    const metadataKey = "sunx:deps";
    expect(await a.outputs[0]!.text()).not.toContain(metadataKey);
    expect(await b.outputs[0]!.text()).toContain(metadataKey);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("zero-dep fast path matches oxc-parser byte-for-byte and falls back safely on complex syntax", () => {
  const simple = `
    @Controller("/mw")
    export class BenchController<T> implements Marker {
      @Get("/users/:id")
      user(ctx: { params: { id: string } }) {
        // comment with class Fake {}
        const s = "class NotAClass { }";
        return { id: ctx.params.id, s };
      }
    }
    class Mw1 implements HttpMiddleware {
      async handle(_ctx: unknown, next: () => Promise<Response>) {
        return next();
      }
    }
  `;
  const fast = tryFastZeroDepTransform(simple, "bench.ts");
  expect(fast).toBeDefined();
  expect(fast).toBe(transformSource(simple, "bench.ts"));

  // Must bail out to oxc-parser on constructor, extends, declare, template expressions, regex, nested classes, class expressions, generic defaults, BOM/shebang, or TSX
  for (const [src, file] of [
    ["export class A { constructor(a: B) {} }", "a.ts"],
    ["export class B extends A {}", "b.ts"],
    ["export declare class C {}", "c.ts"],
    ["export class D { f() { return `${1}`; } }", "d.ts"],
    ["export class E { f() { return /}/; } }", "e.ts"],
    ["export function f() { class Inner {} return Inner; }", "f.ts"],
    ["export const C = class Named {};", "g.ts"],
    ["export class View {}", "view.tsx"],
    ["export class GenericDefault<T = () => { ok: boolean }> {}", "gen.ts"],
    ["export class GenericSimple<T = unknown> {}", "gen2.ts"],
    ["export class GenericParen<T extends (string)> {}", "gen3.ts"],
    ["export class GenericObj<T extends { ok: boolean }> {}", "gen4.ts"],
    ["export class GenericSemi<T extends { a: string; b: number }> {}", "gen5.ts"],
    ["new class Inline {}();", "expr-new.ts"],
    ["void class Inline {};", "expr-void.ts"],
    ["typeof class Inline {};", "expr-typeof.ts"],
    ["await class Inline {};", "expr-await.ts"],
    ["throw class Inline {};", "expr-throw.ts"],
    ["delete class Inline {};", "expr-delete.ts"],
    ["export default return class Inline {};", "expr-return.ts"],
    ["export default yield class Inline {};", "expr-yield.ts"],
    ["export default case class Inline {};", "expr-case.ts"],
    ["#!/usr/bin/env bun\nexport class Cli {}", "cli.ts"],
  ] as const) {
    expect(tryFastZeroDepTransform(src, file)).toBeUndefined();
  }
});

test("plugin returns undefined for unchanged files and caches results keyed by stat", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sunx-plugin-cache-"));
  const plainFile = join(dir, "plain.ts");
  const bomIgnored = join(dir, "bom-ignored.ts");
  const svcFile = join(dir, "svc.ts");
  try {
    await Bun.write(plainFile, "export const n = 1;\n");
    await Bun.write(
      bomIgnored,
      "\uFEFF#!/usr/bin/env bun\n// @sunxjs/transform-ignore\nexport class Ignored {}\n",
    );
    await Bun.write(svcFile, "export class Svc {}\n");

    let handler!: (args: { path: string }) => Promise<unknown>;
    const plugin = createTransformPlugin();
    plugin.setup({
      onLoad(_opts: unknown, cb: (args: { path: string }) => Promise<unknown>) {
        handler = cb;
      },
    } as never);

    expect(await handler({ path: plainFile })).toBeUndefined();
    expect(await handler({ path: bomIgnored })).toBeUndefined();
    const first = (await handler({ path: svcFile })) as { contents: string };
    expect(first.contents).toContain("sunx:deps");
    const second = (await handler({ path: svcFile })) as { contents: string };
    expect(second.contents).toBe(first.contents);

    await Bun.write(svcFile, "export class RenamedSvc {}\n");
    const updated = (await handler({ path: svcFile })) as { contents: string };
    expect(updated.contents).toContain("RenamedSvc");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
