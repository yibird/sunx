import { describe, expect, test } from "bun:test";
import { defineModule } from "@sunxjs/core";
import { Controller, Get } from "@sunxjs/http";
import { ApiDoc, ApiSecurity, generateDocument, type OpenApiControllerEntry } from "../index.ts";

@ApiDoc({ tags: ["Users"] })
@Controller("/users")
class UsersController {
  @Get("/")
  list() {
    return null;
  }
}

@ApiDoc({ tags: ["Health"] })
@Controller("/health")
class HealthController {
  @Get("/")
  health() {
    return null;
  }
}

@ApiDoc({ tags: ["Internal"] })
@Controller("/internal")
class InternalController {
  @Get("/")
  internal() {
    return null;
  }
}

const feature = defineModule({
  name: "Spec",
  providers: [UsersController, HealthController, InternalController],
});
const controllers = [
  { controller: UsersController, module: feature },
  { controller: HealthController, module: feature },
  { controller: InternalController, module: feature },
] as const satisfies readonly OpenApiControllerEntry[];

describe("tag groups", () => {
  const groups = [
    { name: "System", description: "System APIs", tags: ["Users", "Health", "Future"] },
  ] as const;

  test("emits x-tagGroups and warns about ungrouped tags under 3.1", () => {
    const { document, warnings } = generateDocument({
      title: "API",
      version: "1",
      controllers,
      tagGroups: groups,
    });

    expect(document.openapi).toBe("3.1.0");
    expect(document.tags).toEqual([
      { name: "Future" },
      { name: "Health" },
      { name: "Internal" },
      { name: "Users" },
    ]);
    expect(document["x-tagGroups"]).toEqual([
      { name: "System", tags: ["Users", "Health", "Future"] },
    ]);
    expect(warnings.some((warning) => warning.includes("Tag(s) in no tag group"))).toBe(true);
  });

  test("states hierarchy on tags under 3.2", () => {
    const { document, warnings } = generateDocument({
      title: "API",
      version: "1",
      controllers,
      specVersion: "3.2.0",
      tagGroups: groups,
    });

    expect(document.openapi).toBe("3.2.0");
    expect(document["x-tagGroups"]).toBeUndefined();
    expect(document.tags).toEqual([
      { name: "Future", parent: "System" },
      { name: "Health", parent: "System" },
      { name: "Internal" },
      { name: "System", description: "System APIs" },
      { name: "Users", parent: "System" },
    ]);
    expect(warnings.some((warning) => warning.includes("Tag(s) in no tag group"))).toBe(false);
  });

  test("validates duplicate membership and 3.2 cycles", () => {
    expect(() =>
      generateDocument({
        title: "API",
        version: "1",
        controllers,
        tagGroups: [
          { name: "One", tags: ["Users"] },
          { name: "Two", tags: ["Users"] },
        ],
      }),
    ).toThrow(/in both the "One" and the "Two"/);

    expect(() =>
      generateDocument({
        title: "API",
        version: "1",
        controllers,
        specVersion: "3.2.0",
        tagGroups: [
          { name: "One", tags: ["Two"] },
          { name: "Two", tags: ["One"] },
        ],
      }),
    ).toThrow(/contains itself/);

    expect(() =>
      generateDocument({
        title: "API",
        version: "1",
        controllers,
        tagGroups: [
          { name: "One", tags: ["Two"] },
          { name: "Two", tags: ["One"] },
        ],
      }),
    ).not.toThrow();

    expect(() =>
      generateDocument({
        title: "API",
        version: "1",
        controllers,
        tagGroups: [
          { name: "Same", tags: [] },
          { name: "Same", tags: [] },
        ],
      }),
    ).toThrow(/duplicate group/);

    expect(() =>
      generateDocument({
        title: "API",
        version: "1",
        controllers,
        specVersion: "3.3.0" as never,
      }),
    ).toThrow(/specVersion/);
  });
});

@ApiSecurity({ bearer: [] })
@Controller("/secure")
class SecureController {
  @Get("/")
  inherited() {
    return null;
  }

  @ApiSecurity()
  @Get("/open")
  open() {
    return null;
  }

  @ApiSecurity({ bearer: ["admin"] }, { apiKey: [] })
  @Get("/admin")
  admin() {
    return null;
  }
}

const secureFeature = defineModule({ name: "Secure", providers: [SecureController] });
const secureControllers = [
  { controller: SecureController, module: secureFeature },
] as const satisfies readonly OpenApiControllerEntry[];

describe("security schemes", () => {
  test("documents document defaults, class security and method overrides", () => {
    const { document } = generateDocument({
      title: "API",
      version: "1",
      controllers: secureControllers,
      security: [{ bearer: [] }],
      securitySchemes: {
        apiKey: { type: "apiKey", name: "x-api-key", in: "header" },
        bearer: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
      },
    });

    expect(document.security).toEqual([{ bearer: [] }]);
    expect(document.components.securitySchemes).toEqual({
      apiKey: { type: "apiKey", name: "x-api-key", in: "header" },
      bearer: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
    });

    const inherited = document.paths["/secure"]?.get;
    expect(inherited?.security).toEqual([{ bearer: [] }]);

    const open = document.paths["/secure/open"]?.get;
    expect(open?.security).toEqual([]);

    const admin = document.paths["/secure/admin"]?.get;
    expect(admin?.security).toEqual([{ bearer: ["admin"] }, { apiKey: [] }]);
  });

  test("accepts a scheme supplied by an external contributor", () => {
    const { document } = generateDocument({
      title: "API",
      version: "1",
      controllers: secureControllers,
      contribute: [
        {
          securitySchemes: {
            apiKey: { type: "apiKey", name: "x-api-key", in: "header" },
            bearer: { type: "http", scheme: "bearer" },
          },
        },
      ],
    });
    expect(document.paths["/secure/admin"]?.get?.security).toEqual([
      { bearer: ["admin"] },
      { apiKey: [] },
    ]);
    expect(document.components.securitySchemes).toEqual({
      apiKey: { type: "apiKey", name: "x-api-key", in: "header" },
      bearer: { type: "http", scheme: "bearer" },
    });
  });

  test("rejects missing security scheme references", () => {
    expect(() =>
      generateDocument({
        title: "API",
        version: "1",
        controllers: secureControllers,
        securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
      }),
    ).toThrow(/references security scheme "apiKey"/);

    expect(() =>
      generateDocument({
        title: "API",
        version: "1",
        controllers: [],
        security: [{ missing: [] }],
        securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
      }),
    ).toThrow(/Document security references security scheme "missing"/);
  });

  test("validates scheme shapes", () => {
    expect(() =>
      generateDocument({
        title: "API",
        version: "1",
        controllers: [],
        securitySchemes: { key: { type: "apiKey" } as never },
      }),
    ).toThrow(/name is required for apiKey/);

    expect(() =>
      generateDocument({
        title: "API",
        version: "1",
        controllers: [],
        securitySchemes: { auth: { type: "http" } as never },
      }),
    ).toThrow(/scheme is required for http/);

    expect(() =>
      generateDocument({
        title: "API",
        version: "1",
        controllers: [],
        securitySchemes: { oauth: { type: "oauth2" } as never },
      }),
    ).toThrow(/flows is required for oauth2/);

    expect(() =>
      generateDocument({
        title: "API",
        version: "1",
        controllers: [],
        securitySchemes: { odd: { type: "unknown" } as never },
      }),
    ).toThrow(/type must be one of/);
  });
});
