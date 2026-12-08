import { expect, spyOn, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createTransformPlugin } from "@sunx/transform";

const key = Symbol.for("sunx:deps");

test("the public preload registers the transform plugin once", async () => {
  // preload 只在模块首次求值时注册。隔离这一项缓存，重复运行也不会遗留全局钩子。
  const entry = require.resolve("@sunx/transform/preload");
  const previous = require.cache[entry];
  const register = spyOn(Bun, "plugin").mockReturnValue(undefined);
  try {
    delete require.cache[entry];
    await import("@sunx/transform/preload");
    await import("@sunx/transform/preload");
    expect(register).toHaveBeenCalledTimes(1);
    expect(register.mock.calls[0]?.[0]).toMatchObject({
      name: "@sunx/transform",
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
