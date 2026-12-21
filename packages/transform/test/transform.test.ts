import { describe, expect, test } from "bun:test";
import { transformSource } from "@sunxjs/transform";
import { DEPENDENCIES_METADATA, type ClassDependencyMetadata } from "../../core/index.ts";

const asModule = (js: string) =>
  `data:text/javascript;base64,${Buffer.from(js).toString("base64")}`;
function loadTransformed(source: string) {
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(
    transformSource(source, "fixture.ts"),
  );
  return import(asModule(js));
}

describe("@sunxjs/transform", () => {
  test("metadata distinguishes runtime bindings from erased types without dropping parameters", async () => {
    const dependency = asModule("export default class DefaultRepo {} export class External {}");
    const { default: DefaultRepo, External } = await import(dependency);
    const { Service, Local } = await loadTransformed(`
      import DefaultRepo, { External as Repo, type InlinePort } from "${dependency}";
      import type { Port } from "./types-only";
      import type * as typeNs from "./types-only";
      import * as ns from "${dependency}";
      export class Local<T = unknown> {}
      class Shadow {}
      export class Service<Shadow> {
        constructor(readonly one: DefaultRepo, public readonly two: Repo = new Repo(), local: Local,
          qualified: ns.External,
          shadow: Shadow, generic: Local<number>, port: Port, inline: InlinePort, erasedNs: typeNs.Port,
          union: string | number, { id }: { id: string }, untyped, ...remaining: Repo[]) {}
      }
    `);
    expect(Symbol.keyFor(DEPENDENCIES_METADATA)).toBe("sunx:deps");
    const metadata: ClassDependencyMetadata = Service[DEPENDENCIES_METADATA]();
    expect(metadata.version).toBe(1);
    expect(metadata.dependencies.slice(0, 4)).toEqual([
      { kind: "token", index: 0, token: DefaultRepo },
      { kind: "token", index: 1, token: External },
      { kind: "token", index: 2, token: Local },
      { kind: "token", index: 3, token: External },
    ]);
    const erased = [
      "Shadow",
      "Local<number>",
      "Port",
      "InlinePort",
      "typeNs.Port",
      "string | number",
      "{ id: string }",
      "<untyped>",
      "Repo[]",
    ];
    expect(metadata.dependencies.slice(4)).toEqual(
      erased.map((typeName, n) => ({
        kind: "unresolved",
        index: n + 4,
        typeName,
        reason: expect.any(String),
      })),
    );
    expect(Local[DEPENDENCIES_METADATA]()).toEqual({ version: 1, dependencies: [] });
  });

  test("a named default class has its own thunk immediately, but later class references are read lazily", async () => {
    const { descriptor, Later } = await loadTransformed(`
      class Base {}
      export default class Child extends Base {
        constructor();
        constructor(dep: Later);
        constructor(readonly dep: Later = new Later()) { super(); }
      }
      export const descriptor = Object.getOwnPropertyDescriptor(Child, Symbol.for("sunx:deps"));
      export class Later {}
    `);
    expect(descriptor).toMatchObject({ enumerable: false, configurable: true, writable: false });
    expect(descriptor.value()).toEqual({
      version: 1,
      dependencies: [{ kind: "token", index: 0, token: Later }],
    });
  });

  test("ambient declarations, class expressions and nested classes leave the original source unchanged", () => {
    const source = `// 用户源码\nexport declare class Ambient {}\nexport const C = class Named {};\nexport function local() { class Local {} return Local; }`;
    expect(transformSource(source)).toBe(source);
  });

  test.each([
    ["class {", "broken.ts", /could not parse broken\.ts/],
    ["const node = <tag>", "view.tsx", /could not parse view\.tsx/],
  ] as const)("rejects unparsable source in %s", (source, file, detail) => {
    const transform = () => transformSource(source, file);
    expect(transform).toThrow(SyntaxError);
    expect(transform).toThrow(detail);
  });

  test("a derived class without its own constructor defers the error until metadata is read", async () => {
    const { descriptor } = await loadTransformed(`
      class Base {}
      export class Child extends Base {}
      export const descriptor = Object.getOwnPropertyDescriptor(Child, Symbol.for("sunx:deps"));
    `);
    expect(descriptor).toMatchObject({ configurable: true });
    expect(() => descriptor.value()).toThrow(
      /cannot infer inherited constructor dependencies for Child/,
    );
  });

  test("anonymous default classes are left untouched instead of failing module load", () => {
    const source = "export default class {}";
    expect(transformSource(source, "anonymous.ts")).toBe(source);
  });

  test("emits optional: true for optional constructor parameters referencing runtime tokens", async () => {
    const { Dep, Service } = await loadTransformed(`
      export class Dep {}
      export class Service {
        constructor(required: Dep, optional?: Dep, readonly propOpt?: Dep) {}
      }
    `);
    expect(Service[DEPENDENCIES_METADATA]()).toEqual({
      version: 1,
      dependencies: [
        { kind: "token", index: 0, token: Dep },
        { kind: "token", index: 1, token: Dep, optional: true },
        { kind: "token", index: 2, token: Dep, optional: true },
      ],
    });
  });

  test("recognizes OptionalInjected<typeof TOKEN>, optional params with non-runtime types, and TS namespaces", async () => {
    const { Service, TOKEN, Tokens, LocalDep } = await loadTransformed(`
      import type * as CoreTypes from "@sunxjs/core";
      type Injected<T> = T;
      type OptionalInjected<T> = T | undefined;
      export const TOKEN = Symbol("token");
      export namespace Tokens {
        export const NESTED = Symbol("nested");
        export class NsDep {}
      }
      namespace TypeOnlyNs {
        export interface Port {}
      }
      declare namespace AmbientNs {
        export const SECRET: unique symbol;
      }
      export class LocalDep {}
      export class Service {
        constructor(
          readonly a: OptionalInjected<typeof TOKEN>,
          readonly b: CoreTypes.OptionalInjected<typeof Tokens.NESTED>,
          readonly c?: Injected<typeof TOKEN>,
          readonly d?: Tokens.NsDep,
          readonly e: Tokens.NsDep = new Tokens.NsDep(),
          readonly f?: LocalDep,
          readonly g?: TypeOnlyNs.Port,
          readonly h?: typeof AmbientNs.SECRET,
        ) {}
      }
    `);
    expect(Service[DEPENDENCIES_METADATA]()).toEqual({
      version: 1,
      dependencies: [
        { kind: "token", index: 0, token: TOKEN, optional: true },
        { kind: "token", index: 1, token: Tokens.NESTED, optional: true },
        { kind: "token", index: 2, token: TOKEN, optional: true },
        { kind: "token", index: 3, token: Tokens.NsDep, optional: true },
        { kind: "token", index: 4, token: Tokens.NsDep },
        { kind: "token", index: 5, token: LocalDep, optional: true },
        {
          kind: "unresolved",
          index: 6,
          typeName: "TypeOnlyNs.Port",
          reason: expect.stringContaining("optional"),
        },
        {
          kind: "unresolved",
          index: 7,
          typeName: "typeof AmbientNs.SECRET",
          reason: expect.stringContaining("optional"),
        },
      ],
    });
  });

  test("honors transform ignore directive after UTF-8 BOM and shebang", () => {
    const body = "export class Dep {}\nexport class Service { constructor(dep: Dep) {} }\n";
    const withBom = `\uFEFF// @sunxjs/transform-ignore\n${body}`;
    const withShebang = `#!/usr/bin/env bun\n// @sunxjs/transform-ignore\n${body}`;
    const withBoth = `\uFEFF#!/usr/bin/env bun\n// @sunxjs/transform-ignore\n${body}`;
    expect(transformSource(withBom, "bom.ts")).toBe(withBom);
    expect(transformSource(withShebang, "cli.ts")).toBe(withShebang);
    expect(transformSource(withBoth, "both.ts")).toBe(withBoth);
  });

  test("unwraps parenthesized parameter types and preserves UTF-16 offsets after CJK and emoji", async () => {
    const { Repo, Service } = await loadTransformed(`
      // 中文注释与表情 🚀🔥
      const banner = "你好世界 🎉";
      export class Repo {}
      export class Service {
        constructor(readonly repo: ((Repo))) {}
      }
    `);
    expect(Service[DEPENDENCIES_METADATA]()).toEqual({
      version: 1,
      dependencies: [{ kind: "token", index: 0, token: Repo }],
    });
  });

  test("handles uppercase extensions, abstract classes, and non-extensible decorated classes safely", async () => {
    const tsx = transformSource(`export class View { render() { return <div />; } }`, "View.TSX");
    expect(tsx).toContain("sunx:deps");

    const { Frozen, BaseService, Dep } = await loadTransformed(`
      const freeze = <T extends new (...args: never[]) => object>(target: T, ctx: ClassDecoratorContext) => {
        ctx.addInitializer(() => Object.freeze(target));
        return target;
      };
      export class Dep {}
      @freeze
      export class Frozen {
        constructor(dep: Dep) {}
      }
      export abstract class BaseService {
        constructor(readonly dep: Dep) {}
      }
    `);
    expect(Object.isFrozen(Frozen)).toBe(true);
    expect(Object.getOwnPropertyDescriptor(Frozen, DEPENDENCIES_METADATA)).toBeUndefined();
    expect(BaseService[DEPENDENCIES_METADATA]()).toEqual({
      version: 1,
      dependencies: [{ kind: "token", index: 0, token: Dep }],
    });
  });

  test("recognizes TypeScript import-equals runtime bindings in .cts files", () => {
    const output = transformSource(
      `
      import Dep = require("./dep");
      import type Erased = require("./erased");
      export class CtsService {
        constructor(a: Dep, b: Erased, c: Dep.Nested, d: Injected<typeof Dep.TOKEN>) {}
      }
    `,
      "service.cts",
    );
    expect(output).toContain(`{ kind: "token", index: 0, token: Dep }`);
    expect(output).toContain(`"kind":"unresolved","index":1,"typeName":"Erased"`);
    expect(output).toContain(`{ kind: "token", index: 2, token: Dep.Nested }`);
    expect(output).toContain(`{ kind: "token", index: 3, token: Dep.TOKEN }`);
  });

  test("resolves Injected<typeof TOKEN> for imported, local, destructured, function, and namespaced tokens", async () => {
    const tokensModule = asModule(`
      export const IMPORTED = Symbol("imported");
      export const Sub = { DEEP: Symbol("deep") };
      export class Repo {}
    `);
    const { IMPORTED, Sub, Repo } = await import(tokensModule);
    const { Service, LOCAL, DESTRUCTURED, RENAMED, REST_OBJ, FIRST_EL, REST_EL, fnToken, LATER } =
      await loadTransformed(`
      import { IMPORTED } from "${tokensModule}";
      import * as Tokens from "${tokensModule}";
      import type * as CoreTypes from "@sunxjs/core";
      type Injected<T> = T;
      export const LOCAL = Symbol("local");
      const sourceObj = { DESTRUCTURED: Symbol("d"), inner: Symbol("r"), extra: Symbol("e") };
      export const { DESTRUCTURED, inner: RENAMED = Symbol("fallback"), ...REST_OBJ } = sourceObj;
      export const [FIRST_EL, , ...REST_EL] = [Symbol("first"), null, Symbol("rest")];
      export function fnToken() {}
      export class Service {
        constructor(
          readonly a: Injected<typeof IMPORTED>,
          readonly b: Injected<typeof LOCAL>,
          readonly c: CoreTypes.Injected<typeof Tokens.IMPORTED>,
          readonly d: (Injected<(typeof Tokens.Sub.DEEP)>),
          readonly e: Injected<typeof DESTRUCTURED>,
          readonly f: Injected<typeof RENAMED>,
          readonly g: Injected<typeof REST_OBJ>,
          readonly h: Injected<typeof FIRST_EL>,
          readonly i: Injected<typeof REST_EL>,
          readonly j: Injected<typeof fnToken>,
          readonly k: Injected<typeof LATER>,
          readonly l: Tokens.Repo,
        ) {}
      }
      export const LATER = Symbol("later");
    `);
    expect(Service[DEPENDENCIES_METADATA]()).toEqual({
      version: 1,
      dependencies: [
        { kind: "token", index: 0, token: IMPORTED },
        { kind: "token", index: 1, token: LOCAL },
        { kind: "token", index: 2, token: IMPORTED },
        { kind: "token", index: 3, token: Sub.DEEP },
        { kind: "token", index: 4, token: DESTRUCTURED },
        { kind: "token", index: 5, token: RENAMED },
        { kind: "token", index: 6, token: REST_OBJ },
        { kind: "token", index: 7, token: FIRST_EL },
        { kind: "token", index: 8, token: REST_EL },
        { kind: "token", index: 9, token: fnToken },
        { kind: "token", index: 10, token: LATER },
        { kind: "token", index: 11, token: Repo },
      ],
    });
  });

  test("emits clear unresolved diagnostics for invalid Injected<...> and non-value qualified references", () => {
    const output = transformSource(
      `
      import type { ErasedToken } from "./erased";
      import type * as TypeNs from "./types";
      import * as ValueNs from "./values";
      declare const AMBIENT: unique symbol;
      declare function ambientFn(): void;
      interface Port {}
      export class BadService<Shadow, ValueNs> {
        constructor(
          a: Injected<typeof Unknown>,
          b: Injected<typeof AMBIENT>,
          c: Injected<typeof ErasedToken>,
          d: Injected<Port>,
          e: Injected<typeof ValueNs.TOKEN, Extra>,
          f: Injected<typeof import("./x").Y>,
          g: Injected<typeof this.TOKEN>,
          h: Injected<typeof Shadow>,
          i: Injected<typeof ambientFn>,
          j: ValueNs.ShadowedByGeneric,
          k: TypeNs.Repo,
          l: UnknownNs.Repo,
          m?: Injected<typeof Unknown>,
        ) {}
      }
      export class Injected {}
      export class PlainClassNamedInjected {
        constructor(dep: Injected, genericNs: ValueNs.Box<number>) {}
      }
    `,
      "bad-injected.ts",
    );

    // 校验 0..8 全部为 Injected<typeof TOKEN> 专用诊断。
    for (let i = 0; i <= 8; i++) {
      expect(output).toContain(`"kind":"unresolved","index":${i}`);
      expect(output).toContain(
        "Injected<typeof TOKEN> requires a single typeof reference to an in-scope value token",
      );
    }
    expect(output).toContain(
      `"kind":"unresolved","index":9,"typeName":"ValueNs.ShadowedByGeneric"`,
    );
    expect(output).toContain(`"kind":"unresolved","index":10,"typeName":"TypeNs.Repo"`);
    expect(output).toContain(`"kind":"unresolved","index":11,"typeName":"UnknownNs.Repo"`);
    expect(output).toContain(
      `"kind":"unresolved","index":12,"typeName":"Injected<typeof Unknown>"`,
    );
    expect(output).toContain(
      "Injected<typeof TOKEN> requires a single typeof reference to an in-scope value token",
    );
    // 未带类型参数的同名类 `Injected` 仍按普通类引用解析；带泛型的限定名仍标记为 unresolved。
    expect(output).toContain(`{ kind: "token", index: 0, token: Injected }`);
    expect(output).toContain(`"kind":"unresolved","index":1,"typeName":"ValueNs.Box<number>"`);
  });
});
