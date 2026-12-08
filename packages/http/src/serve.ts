import type { ApplicationOptions, Config, EventMap, ModuleInput } from "@sunx/core";
import { HttpFactory, type ListeningHttpServer } from "./application.ts";

/** `serve()` 便捷启动入口的配置选项。 */
export interface ServeOptions<C extends Config<any> = Config, E extends object = EventMap> {
  /** 透传给 Core `createApp()` 的应用选项（logger、config、overrides、diagnostics、closeTimeout）。 */
  readonly application?: ApplicationOptions<C, E>;
  /** 安装 SIGINT/SIGTERM 处理器并优雅关闭。默认 false。 */
  readonly signals?: boolean;
  /** 覆盖 `HttpModule.forRoot({ server: { port } })`。 */
  readonly port?: number;
}

/**
 * 单次调用便捷入口，内部就是 `HttpFactory.create()` + `listen()`：
 *
 * ```ts
 * const server = await serve(root, { signals: true });
 * console.log(server.url);
 * ```
 *
 * 若 `listen()` 失败（例如非法端口或端口被占用），会自动关闭已初始化的应用并卸载信号监听，避免资源泄漏。
 * 需要更细控制时直接使用 `HttpFactory.create()`，然后 `app.listen(port)` / `server.close()`。
 */
export async function serve<C extends Config<any> = Config, E extends object = EventMap>(
  root: ModuleInput,
  options: ServeOptions<C, E> = {},
): Promise<ListeningHttpServer<C, E>> {
  const app = await HttpFactory.create<C, E>(root, {
    ...options.application,
    ...(options.port === undefined ? {} : { port: options.port }),
    shutdownHooks: options.signals ?? false,
  });
  try {
    return await app.listen(options.port);
  } catch (cause) {
    try {
      await app.close();
    } catch {
      // 保留原始监听失败原因。
    }
    throw cause;
  }
}
