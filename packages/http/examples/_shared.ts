import { createLogger, defineModule, type Application, type ModuleDefinition } from "@sunxjs/core";
import {
  HttpFactory,
  HttpModule,
  type ControllerInput,
  type GatewayInput,
  type HttpModuleOptions,
  type HttpServer,
  type HttpServerSettings,
  type MiddlewareInput,
} from "@sunxjs/http";

export interface ServeExampleOptions {
  readonly name: string;
  /** The feature module that declares controllers/gateways/middleware. */
  readonly feature: ModuleDefinition;
  readonly controllers?: readonly ControllerInput[];
  readonly gateways?: readonly GatewayInput[];
  readonly middleware?: readonly MiddlewareInput[];
  readonly http?: Omit<
    HttpModuleOptions,
    "imports" | "controllers" | "gateways" | "middleware" | "server"
  > & {
    readonly server?: HttpServerSettings;
  };
}

/**
 * Example-only bootstrap: focused example files keep HTTP wiring out of the
 * scenario. See basic.ts for the complete `HttpFactory` + HttpModule setup.
 */
export async function serveExample(
  options: ServeExampleOptions,
): Promise<{ readonly app: Application; readonly server: HttpServer }> {
  const port = options.http?.server?.port ?? Number(process.env.PORT ?? 3000);
  const http = HttpModule.forRoot({
    ...options.http,
    imports: [options.feature],
    ...(options.controllers === undefined ? {} : { controllers: options.controllers }),
    ...(options.gateways === undefined ? {} : { gateways: options.gateways }),
    ...(options.middleware === undefined ? {} : { middleware: options.middleware }),
    server: { ...options.http?.server, port },
  });
  const root = defineModule({ name: options.name, imports: [options.feature, http] });
  const app = await HttpFactory.create(root, {
    logger: createLogger(),
    shutdownHooks: true,
  });
  const server = await app.listen(port);

  console.log(`[${options.name}] listening on ${server.url}`);
  console.log(
    `routes: ${server.routes.map((route) => `${route.method} ${route.path}`).join(", ")}`,
  );
  if (server.gatewayPaths.length > 0) {
    console.log(`gateways: ${server.gatewayPaths.join(", ")}`);
  }
  return { app, server };
}
