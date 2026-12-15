import { afterEach, expect, test } from "bun:test";
import { defineModule } from "@sunxjs/core";
import {
  Controller,
  WebSocket,
  Get,
  HttpDefinitionError,
  OnOpen,
  type HttpContext,
  type HttpMiddleware,
  type HttpNext,
  type SocketContext,
} from "../index.ts";
import { closeApps, createHttpApp, localMetadata, startHttp } from "./support.ts";

afterEach(closeApps);

class TagMiddleware implements HttpMiddleware {
  async handle(_ctx: HttpContext, next: HttpNext): Promise<Response> {
    const response = await next();
    const headers = new Headers(response.headers);
    headers.set("x-inferred-module", "1");
    return new Response(response.body, { status: response.status, headers });
  }
}
localMetadata(TagMiddleware);

@Controller("/inferred")
class InferredController {
  @Get("/")
  index(ctx: HttpContext) {
    return { module: ctx.route.module };
  }
}
localMetadata(InferredController);

@WebSocket("/inferred-ws")
class InferredGateway {
  @OnOpen()
  open(ctx: SocketContext): void {
    ctx.send("ready");
  }
}
localMetadata(InferredGateway);

test("infers controller, middleware and gateway modules from class providers", async () => {
  const feature = defineModule({
    providers: [InferredController, TagMiddleware, InferredGateway],
  });
  const { server } = await startHttp({
    feature,
    middleware: [TagMiddleware],
    controllers: [
      {
        controller: InferredController,
        middleware: [TagMiddleware],
      },
    ],
    gateways: [InferredGateway],
  });

  expect(server.routes).toContainEqual(
    expect.objectContaining({
      method: "GET",
      path: "/inferred",
      module: "<anonymous>",
    }),
  );
  expect(server.gatewayPaths).toContain("/inferred-ws");

  const response = await fetch(new URL("/inferred", server.url));
  expect(response.status).toBe(200);
  expect(response.headers.get("x-inferred-module")).toBe("1");
  expect(await response.json()).toEqual({ module: "<anonymous>" });
});

async function expectBootFailure(
  setup: Parameters<typeof createHttpApp>[0],
  pattern: RegExp,
): Promise<void> {
  const { app } = createHttpApp(setup);
  let failure: unknown;
  try {
    await app.init();
    await app.start();
  } catch (cause) {
    failure = cause;
  }
  expect(failure).toBeDefined();
  const chain: unknown[] = [];
  let current: unknown = failure;
  while (current && typeof current === "object" && !chain.includes(current)) {
    chain.push(current);
    current = (current as { cause?: unknown }).cause;
  }
  const definition = chain.find((candidate) => candidate instanceof HttpDefinitionError);
  expect(definition).toBeInstanceOf(HttpDefinitionError);
  expect((definition as Error).message).toMatch(pattern);
}

test("requires an explicit module for value providers", async () => {
  @Controller("/value")
  class ValueController {
    @Get("/")
    index() {
      return {};
    }
  }
  const instance = new ValueController();
  const feature = defineModule({
    providers: [{ provide: ValueController, useValue: instance }],
  });

  await expectBootFailure(
    {
      feature,
      controllers: [ValueController],
    },
    /Cannot infer module for controller/,
  );
});

test("requires an explicit module when the class token is declared in multiple modules", async () => {
  @Controller("/shared")
  class SharedController {
    @Get("/")
    index() {
      return {};
    }
  }
  localMetadata(SharedController);
  const first = defineModule({ name: "First", providers: [SharedController] });
  const second = defineModule({ name: "Second", providers: [SharedController] });

  await expectBootFailure(
    {
      feature: first,
      rootImports: [first, second],
      controllers: [SharedController],
    },
    /Ambiguous module for controller .*First, Second/,
  );
});

test("modules rejects business modules that are not in the application graph", async () => {
  const feature = defineModule({
    name: "Detached",
    providers: [InferredController],
  });
  await expectBootFailure(
    {
      feature,
      options: { modules: [feature] },
      rootImports: [],
    },
    /not part of the application graph/,
  );
});

test("modules registers decorated class providers from explicitly listed modules", async () => {
  @Controller("/discovered")
  class DiscoveredController {
    @Get("/")
    index() {
      return { discovered: true };
    }
  }
  localMetadata(DiscoveredController);

  @WebSocket("/discovered-ws")
  class DiscoveredGateway {
    @OnOpen()
    open(ctx: SocketContext): void {
      ctx.send("ready");
    }
  }
  localMetadata(DiscoveredGateway);

  const feature = defineModule({
    providers: [DiscoveredController, DiscoveredGateway],
  });
  const { server } = await startHttp({
    feature,
    options: { modules: [feature] },
  });

  expect(server.routes).toContainEqual(
    expect.objectContaining({
      method: "GET",
      path: "/discovered",
    }),
  );
  expect(server.gatewayPaths).toContain("/discovered-ws");
  const response = await fetch(new URL("/discovered", server.url));
  expect(await response.json()).toEqual({ discovered: true });
});
