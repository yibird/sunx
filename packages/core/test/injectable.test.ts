import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createApp,
  defineModule,
  DEPENDENCIES_METADATA,
  DependencyMetadataError,
  Injectable,
  ProviderRegistrationError,
} from "../index.ts";
import { NO_DECORATOR_DEPENDENCIES } from "../src/injectable.ts";

test("static inject declares constructor dependencies without Transform", async () => {
  class Repository {
    static readonly inject = [] as const;
  }
  class Service {
    static readonly inject = [Repository] as const;
    constructor(readonly repository: Repository) {}
  }

  const app = createApp(defineModule({ providers: [Repository, Service] }));
  try {
    await app.init();
    const service = app.get(Service);
    expect(service.repository).toBeInstanceOf(Repository);
  } finally {
    await app.close();
  }
});

test("@Injectable sets static inject without Transform metadata", async () => {
  @Injectable()
  class Repository {}

  @Injectable(Repository)
  class Service {
    constructor(readonly repository: Repository) {}
  }

  const app = createApp(defineModule({ providers: [Repository, Service] }));
  try {
    await app.init();
    expect(app.get(Service).repository).toBeInstanceOf(Repository);
    expect((Service as unknown as { inject: readonly unknown[] }).inject).toEqual([Repository]);
    expect(Object.isFrozen((Service as unknown as { inject: readonly unknown[] }).inject)).toBe(
      true,
    );
  } finally {
    await app.close();
  }
});

test("bare @Injectable uses own Transform metadata, including defaulted parameters", async () => {
  @Injectable()
  class Service {
    constructor(readonly value = "default") {}
  }
  Object.defineProperty(Service, DEPENDENCIES_METADATA, {
    value: () => ({ version: 1, dependencies: [{ kind: "token", index: 0, token: "value" }] }),
  });
  const app = createApp({ providers: [Service, { provide: "value", useValue: "injected" }] });
  try {
    await app.init();
    expect(app.get(Service).value).toBe("injected");
  } finally {
    await app.close();
  }
});

test("static inject takes precedence over Transform metadata", async () => {
  class Repository {
    static readonly inject = [] as const;
  }
  class Service {
    static readonly inject = [Repository] as const;
    constructor(readonly repository: Repository) {}
  }
  Object.defineProperty(Service, DEPENDENCIES_METADATA, {
    value: () => ({ version: 1, dependencies: [{ kind: "token", index: 0, token: "wrong" }] }),
  });

  const app = createApp(
    defineModule({
      providers: [Repository, { provide: "wrong", useValue: "wrong" }, Service],
    }),
  );
  try {
    await app.init();
    expect(app.get(Service).repository).toBeInstanceOf(Repository);
  } finally {
    await app.close();
  }
});

test("invalid static inject fails with dependency metadata errors", async () => {
  class Repository {
    static readonly inject = [] as const;
  }
  class MissingParameters {
    static readonly inject = [] as const;
    constructor(readonly repository: Repository) {}
  }
  class InvalidToken {
    static readonly inject = [42] as never;
  }
  class NotAnArray {
    static readonly inject = { length: 0 } as never;
  }

  for (const [provider, detail] of [
    [MissingParameters, "missing required constructor parameters"],
    [InvalidToken, "invalid token"],
    [NotAnArray, "must be an array"],
  ] as const) {
    const app = createApp(defineModule({ providers: [Repository, provider as never] }));
    try {
      let failure: unknown;
      try {
        await app.init();
      } catch (cause) {
        failure = cause;
      }
      expect(failure).toBeInstanceOf(DependencyMetadataError);
      expect(failure).toMatchObject({ message: expect.stringContaining(detail) });
    } finally {
      await app.close();
    }
  }
});

test("Injectable validates its arguments eagerly", () => {
  expect(() => Injectable(42 as never)).toThrow(ProviderRegistrationError);
});

test("@Injectable rejects non-class decoration and non-configurable static inject", () => {
  const decorate = Injectable() as unknown as (
    target: Function,
    context: { kind: string },
  ) => Function;
  expect(() => decorate(class {}, { kind: "method" })).toThrow(ProviderRegistrationError);

  class Locked {
    static readonly inject = Object.freeze([]);
  }
  Object.defineProperty(Locked, "inject", {
    value: Object.freeze([]),
    configurable: false,
    writable: false,
  });
  expect(() => decorate(Locked, { kind: "class" })).toThrow(ProviderRegistrationError);
});

test("bare @Injectable marker from a second module copy still consumes Transform metadata while explicit static inject = [] is rejected", async () => {
  const secondCopyUrl = `${pathToFileURL(resolve(import.meta.dir, "../src/injectable.ts")).href}?cross-copy=1`;
  const secondCopy = (await import(secondCopyUrl)) as typeof import("../src/injectable.ts");

  expect(secondCopy.NO_DECORATOR_DEPENDENCIES).not.toBe(NO_DECORATOR_DEPENDENCIES);

  class Repository {
    static readonly inject = [] as const;
  }

  const OtherInjectable = secondCopy.Injectable;
  @OtherInjectable()
  class CrossCopyService {
    constructor(readonly repository: Repository) {}
  }
  Object.defineProperty(CrossCopyService, DEPENDENCIES_METADATA, {
    value: () => ({
      version: 1,
      dependencies: [{ kind: "token", index: 0, token: Repository }],
    }),
  });

  expect(Object.getOwnPropertyDescriptor(CrossCopyService, "inject")?.value).toBe(
    secondCopy.NO_DECORATOR_DEPENDENCIES,
  );
  expect(Object.getOwnPropertyDescriptor(CrossCopyService, "inject")?.value).not.toBe(
    NO_DECORATOR_DEPENDENCIES,
  );

  const okApp = createApp(defineModule({ providers: [Repository, CrossCopyService] }));
  try {
    await okApp.init();
    expect(okApp.get(CrossCopyService).repository).toBeInstanceOf(Repository);
  } finally {
    await okApp.close();
  }

  class ExplicitEmptyWithTransform {
    static readonly inject = [] as const;
    constructor(readonly repository: Repository) {}
  }
  Object.defineProperty(ExplicitEmptyWithTransform, DEPENDENCIES_METADATA, {
    value: () => ({
      version: 1,
      dependencies: [{ kind: "token", index: 0, token: Repository }],
    }),
  });

  const badApp = createApp(defineModule({ providers: [Repository, ExplicitEmptyWithTransform] }));
  try {
    let failure: unknown;
    try {
      await badApp.init();
    } catch (cause) {
      failure = cause;
    }
    expect(failure).toBeInstanceOf(DependencyMetadataError);
    expect(failure).toMatchObject({
      message: expect.stringContaining("missing required constructor parameters"),
    });
  } finally {
    await badApp.close();
  }
});

test("implicitly-forwarding subclasses validate ancestor required constructor arity while preserving explicit/default/compiled cases", async () => {
  class Dep {
    static readonly inject = [] as const;
    readonly tag = "dep";
  }

  class BaseRequired {
    constructor(readonly dep: Dep) {}
  }

  // Negative 1: static inject = [] on Child extends BaseRequired must fail instead of passing undefined
  class ChildEmptyInject extends BaseRequired {
    static readonly inject = [] as const;
  }

  // Negative 2: bare @Injectable() without Transform metadata on Child extends BaseRequired
  @Injectable()
  class ChildBareInjectable extends BaseRequired {}

  // Negative 3: empty Transform metadata on Child extends BaseRequired
  class ChildEmptyTransform extends BaseRequired {}
  Object.defineProperty(ChildEmptyTransform, DEPENDENCIES_METADATA, {
    value: () => ({ version: 1, dependencies: [] }),
  });

  // Negative 4: multi-level inheritance GrandChild -> Mid -> BaseRequired
  class Mid extends BaseRequired {}
  class GrandChildEmptyInject extends Mid {
    static readonly inject = [] as const;
  }

  for (const Sub of [
    ChildEmptyInject,
    ChildBareInjectable,
    ChildEmptyTransform,
    GrandChildEmptyInject,
  ]) {
    const app = createApp(defineModule({ providers: [Dep, Sub] }));
    try {
      let failure: unknown;
      try {
        await app.init();
      } catch (cause) {
        failure = cause;
      }
      expect(failure).toBeInstanceOf(DependencyMetadataError);
      expect(failure).toMatchObject({
        message: expect.stringContaining("missing required constructor parameters"),
      });
    } finally {
      await app.close();
    }
  }

  // Negative 5: useClass with explicit empty inject on implicitly-forwarding subclass
  const badUseClassApp = createApp(
    defineModule({
      providers: [Dep, { provide: "child", useClass: Mid, inject: [] }],
    }),
  );
  try {
    await expect(badUseClassApp.init()).rejects.toBeInstanceOf(ProviderRegistrationError);
  } finally {
    await badUseClassApp.close();
  }

  // Positive 1: explicit static inject = [Dep] satisfies ancestor required arity
  class ChildWithDep extends BaseRequired {
    static readonly inject = [Dep] as const;
  }

  // Positive 2: explicit constructor() { super(fixed); } is zero-arg and works with static inject = [] or bare @Injectable()
  const fixedDep = new Dep();
  class ChildExplicitSuper extends BaseRequired {
    static readonly inject = [] as const;
    constructor() {
      super(fixedDep);
    }
  }

  @Injectable()
  class ChildExplicitSuperBare extends BaseRequired {
    constructor() {
      super(fixedDep);
    }
  }

  // Positive 3: ancestor with default parameter has 0 required params
  class BaseWithDefault {
    constructor(readonly dep: Dep = fixedDep) {}
  }
  class ChildDefaultBase extends BaseWithDefault {
    static readonly inject = [] as const;
  }
  @Injectable()
  class ChildDefaultBaseBare extends BaseWithDefault {}

  // Positive 4: precompiled ZERO_ARG_CLASS_METADATA subclass with explicit static inject = [] is preserved
  class CompiledChild extends BaseRequired {
    static readonly inject = [] as const;
    constructor() {
      super(fixedDep);
    }
  }
  Object.defineProperty(CompiledChild, Symbol.for("sunx:zero-arg-class"), {
    value: true,
  });

  const okApp = createApp(
    defineModule({
      providers: [
        Dep,
        ChildWithDep,
        ChildExplicitSuper,
        ChildExplicitSuperBare,
        ChildDefaultBase,
        ChildDefaultBaseBare,
        CompiledChild,
      ],
    }),
  );
  try {
    await okApp.init();
    expect(okApp.get(ChildWithDep).dep).toBe(okApp.get(Dep));
    expect(okApp.get(ChildExplicitSuper).dep).toBe(fixedDep);
    expect(okApp.get(ChildExplicitSuperBare).dep).toBe(fixedDep);
    expect(okApp.get(ChildDefaultBase).dep).toBe(fixedDep);
    expect(okApp.get(ChildDefaultBaseBare).dep).toBe(fixedDep);
    expect(okApp.get(CompiledChild).dep).toBe(fixedDep);
  } finally {
    await okApp.close();
  }
});
