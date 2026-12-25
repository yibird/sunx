import { afterEach, expect, test } from "bun:test";
import { createApp, createToken, defineModule } from "@sunxjs/core";
import { Controller, ErrorFilter, Get, HttpError, HttpModule, type HttpContext } from "../index.ts";
import { closeApps, localMetadata, startHttp } from "./support.ts";

afterEach(closeApps);

test("HttpError.toHeaders supplies an independent, writable ResponseInit header set", () => {
  const original = new Headers({ "retry-after": "2" });
  const error = new HttpError(429, undefined, { headers: original });
  const headers = error.toHeaders();
  headers.set("retry-after", "5");
  expect(new Response(null, { headers }).headers.get("retry-after")).toBe("5");
  expect(error.headers).toBe(original);
  expect(error.toHeaders().get("retry-after")).toBe("2");
  const pairs: string[][] = [["x-id", "one"]];
  expect(new HttpError(400, undefined, { headers: pairs }).toHeaders().get("x-id")).toBe("one");
  expect(new HttpError(400).toHeaders().has("x-id")).toBe(false);
});

const PREFIX = createToken<string>("test:error-filter-prefix");

class DomainError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "DomainError";
  }
}

class DomainFilter extends ErrorFilter {
  static readonly inject = [PREFIX] as const;

  constructor(private readonly prefix: string) {
    super();
  }

  override handleError(error: unknown, ctx: HttpContext): Response | Promise<Response> {
    if (error instanceof DomainError) {
      return ctx.json({ filtered: `${this.prefix}:${error.code}` }, { status: 422 });
    }
    return super.handleError(error, ctx);
  }
}

@Controller("/filtered")
class FilteredController {
  @Get("/domain")
  domain() {
    throw new DomainError("boom");
  }

  @Get("/runtime")
  runtime() {
    throw new Error("unexpected");
  }
}
localMetadata(FilteredController);

test("ErrorFilter classes are resolved from the container and can inject dependencies", async () => {
  const feature = defineModule({
    name: "Filtered",
    providers: [{ provide: PREFIX, useValue: "app" }, DomainFilter, FilteredController],
  });
  const { server } = await startHttp({
    feature,
    controllers: [{ controller: FilteredController, module: feature }],
    options: { onError: DomainFilter },
  });

  const filtered = await fetch(`${server.url!.replace(/\/$/, "")}/filtered/domain`);
  expect(filtered.status).toBe(422);
  expect(await filtered.json()).toEqual({ filtered: "app:boom" });

  const fallback = await fetch(`${server.url!.replace(/\/$/, "")}/filtered/runtime`);
  expect(fallback.status).toBe(500);
  expect(await fallback.json()).toEqual({ statusCode: 500, message: "Internal Server Error" });
});

test("onError filter classes must be registered as class providers", async () => {
  class UnregisteredFilter extends ErrorFilter {
    override handleError(): Response {
      return new Response("unused");
    }
  }
  localMetadata(UnregisteredFilter);

  const feature = defineModule({ name: "Filtered", providers: [FilteredController] });
  const http = HttpModule.forRoot({ onError: UnregisteredFilter });
  const app = createApp({ name: "Root", imports: [feature, http] });
  try {
    await app.init();
    await expect(app.start()).rejects.toThrow(/must be registered as a class Provider/);
  } finally {
    await app.close();
  }
});

test("a filter declared in multiple modules fails startup instead of choosing one", async () => {
  class SharedFilter extends ErrorFilter {
    override handleError(): Response {
      return new Response("shared");
    }
  }
  localMetadata(SharedFilter);

  const first = defineModule({ name: "First", providers: [SharedFilter] });
  const second = defineModule({ name: "Second", providers: [SharedFilter] });
  const feature = defineModule({ name: "Filtered", providers: [FilteredController] });
  const http = HttpModule.forRoot({ onError: SharedFilter });
  const app = createApp({ name: "Root", imports: [first, second, feature, http] });
  try {
    await app.init();
    await expect(app.start()).rejects.toThrow(/Ambiguous module for onError filter/);
  } finally {
    await app.close();
  }
});

test("filters that throw or return non-Response still produce the generic 500 JSON", async () => {
  class ThrowingFilter extends ErrorFilter {
    override handleError(): Response {
      throw new Error("filter failed");
    }
  }
  localMetadata(ThrowingFilter);

  const feature = defineModule({
    name: "Filtered",
    providers: [ThrowingFilter, FilteredController],
  });
  const { server } = await startHttp({
    feature,
    controllers: [{ controller: FilteredController, module: feature }],
    options: { onError: ThrowingFilter },
  });

  const response = await fetch(`${server.url!.replace(/\/$/, "")}/filtered/domain`);
  expect(response.status).toBe(500);
  expect(response.headers.get("content-type")).toContain("application/json");
  expect(await response.json()).toEqual({ statusCode: 500, message: "Internal Server Error" });

  class BrokenReturnFilter extends ErrorFilter {
    override handleError(): Response {
      return "not a response" as never;
    }
  }
  localMetadata(BrokenReturnFilter);

  const brokenFeature = defineModule({
    name: "BrokenFiltered",
    providers: [BrokenReturnFilter, FilteredController],
  });
  const { server: brokenServer } = await startHttp({
    feature: brokenFeature,
    controllers: [{ controller: FilteredController, module: brokenFeature }],
    options: { onError: BrokenReturnFilter },
  });

  const brokenResponse = await fetch(`${brokenServer.url!.replace(/\/$/, "")}/filtered/domain`);
  expect(brokenResponse.status).toBe(500);
  expect(await brokenResponse.json()).toEqual({
    statusCode: 500,
    message: "Internal Server Error",
  });
});

test("middleware returning a non-Response is converted to a generic 500 JSON response", async () => {
  class BadMiddleware {
    handle(): Response {
      return undefined as never;
    }
  }
  localMetadata(BadMiddleware);

  @Controller("/bad-mw")
  class OkController {
    @Get("/")
    ok() {
      return { ok: true };
    }
  }
  localMetadata(OkController);

  const feature = defineModule({
    name: "BadMw",
    providers: [BadMiddleware, OkController],
  });
  const { server } = await startHttp({
    feature,
    controllers: [{ controller: OkController, module: feature }],
    middleware: [{ middleware: BadMiddleware as never, module: feature }],
  });

  const response = await fetch(`${server.url!.replace(/\/$/, "")}/bad-mw`);
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ statusCode: 500, message: "Internal Server Error" });
});
