import { expect, test } from "bun:test";
import {
  createApp,
  defineModule,
  DEPENDENCIES_METADATA,
  DependencyMetadataError,
  Injectable,
  ProviderRegistrationError,
} from "../index.ts";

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
