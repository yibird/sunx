import {
  createApp,
  DEPENDENCIES_METADATA,
  type Application,
  type DynamicModule,
  type ModuleDefinition,
} from "@sunxjs/core";
import {
  HttpModule,
  HttpServer,
  type ControllerInput,
  type GatewayInput,
  type HttpModuleOptions,
  type MiddlewareInput,
} from "../index.ts";

export const apps: Application[] = [];

export async function closeApps(): Promise<void> {
  for (const app of apps.splice(0)) {
    try {
      await app.stop();
    } catch {
      /* already stopped */
    }
    try {
      await app.close();
    } catch {
      /* already closed */
    }
  }
}

/** 测试回调内声明的类不会被 Transform 处理，因此手动写入等价元数据。 */
export function localMetadata(type: Function, dependencies: readonly unknown[] = []): void {
  if (Object.hasOwn(type, DEPENDENCIES_METADATA)) return;
  Object.defineProperty(type, DEPENDENCIES_METADATA, {
    value: () => ({
      version: 1,
      dependencies: dependencies.map((token, index) => ({ kind: "token", index, token })),
    }),
  });
}

export interface HttpAppSetup {
  readonly feature: ModuleDefinition;
  readonly controllers?: readonly ControllerInput[];
  readonly gateways?: readonly GatewayInput[];
  readonly middleware?: readonly MiddlewareInput[];
  readonly options?: HttpModuleOptions;
  /** 默认导入 feature；测试 HttpModuleOptions.imports 时可显式传空数组。 */
  readonly rootImports?: readonly ModuleDefinition[];
}

export function createHttpApp(setup: HttpAppSetup): { app: Application; http: DynamicModule } {
  const http = HttpModule.forRoot({
    ...setup.options,
    controllers: setup.controllers,
    gateways: setup.gateways,
    middleware: setup.middleware,
    server: { port: 0, ...setup.options?.server },
  });
  const app = createApp({
    name: "Root",
    imports: [...(setup.rootImports ?? [setup.feature]), http],
  });
  apps.push(app);
  return { app, http };
}

export async function startHttp(setup: HttpAppSetup) {
  const { app, http } = createHttpApp(setup);
  await app.init();
  await app.start();
  return { app, http, server: app.get(HttpServer) };
}
