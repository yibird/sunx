import type {
  Application,
  Config,
  DiagnosticEvent,
  EventMap,
  ModuleDefinition,
} from "@sunxjs/core";
import type { TestClock } from "./clock.ts";
import type { EventRecorder } from "./events.ts";
import type { TestServer } from "./server.ts";

/** 内联测试模块元数据：传 `controllers` / `gateways` / `middleware` 时自动装配 `@sunxjs/http`。 */
export interface TestingModuleMetadata extends ModuleDefinition {
  readonly controllers?: readonly unknown[];
  readonly gateways?: readonly unknown[];
  readonly middleware?: readonly unknown[];
  readonly prefix?: string;
  readonly http?: Readonly<Record<string, unknown>>;
}

export interface TestingCompileOptions {
  /** 是否在 `init()` 后预编译 HTTP 路由与中间件（不绑定 TCP 端口），默认 `false`。 */
  readonly bootstrap?: boolean;
  /** 是否在 `init()` 后立即调用 `app.start()`，默认 `false`。 */
  readonly start?: boolean;
  /** 关闭流程超时毫秒数。 */
  readonly closeTimeout?: number;
  /** 诊断事件回调。 */
  readonly diagnostics?: (event: DiagnosticEvent) => void;
}

/** 增强后的测试应用句柄：透传全部 `Application` 能力，附加事件录制器、虚拟时钟、零端口 `inject()` 与随机端口 `listen()`。 */
export interface TestingApp<
  C extends Config<any> = Config,
  E extends object = EventMap,
> extends Application<C, E> {
  readonly eventsRecorder: EventRecorder<E>;
  readonly clock: TestClock;
  /** 若容器存在 `HttpServer`，预编译路由与中间件（不绑定端口）；否则为空操作并返回 `this`。 */
  bootstrap(): Promise<this>;
  /** 零端口内存 HTTP 请求分发（委托给容器内 `HttpServer.fetch()`）。 */
  inject(input: unknown): Promise<Response>;
  /** 在随机端口（默认 `0`）上启动真实 HTTP/WS 测试服务器，并在 `app.close()` 时自动关闭。 */
  listen(port?: number): Promise<TestServer>;
}
