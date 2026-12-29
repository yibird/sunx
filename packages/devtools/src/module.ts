// @sunxjs/transform-ignore
import {
  createToken,
  defineModule,
  MODULES,
  type DependencyGraphSnapshot,
  type DynamicModule,
  type ModuleRegistry,
} from "@sunxjs/core";
import {
  defineController,
  html,
  HttpServer,
  json,
  SseStream,
  type HttpContext,
  type HttpMiddleware,
  type HttpNext,
  type MetadataKey,
} from "@sunxjs/http";
import { DevToolsCollector, type DevToolsScheduleAdapter } from "./collector.ts";
import { renderDevToolsHtml } from "./dashboard-html.ts";

export interface DevToolsOptions {
  /** Base mount path for the dashboard & APIs. Default: `"/__sunx"`. */
  readonly path?: string;
  /** Maximum HTTP trace entries kept in memory. Default: `200`. */
  readonly maxTraces?: number;
  /** Maximum log entries kept in memory. Default: `200`. */
  readonly maxLogs?: number;
  /** Allow enabling DevTools even when `NODE_ENV === "production"`. Default: `false`. */
  readonly allowInProduction?: boolean;
  /** Optional graph snapshot provider (e.g. `() => app.graph()`). */
  readonly graph?: () => DependencyGraphSnapshot | undefined;
  /** Optional scheduler adapter for viewing & manually triggering scheduled jobs. */
  readonly scheduler?: DevToolsScheduleAdapter;
}

export const DEVTOOLS_COLLECTOR = createToken<DevToolsCollector>("sunx:devtools:collector");

function normalizeBasePath(raw: string | undefined): string {
  const path = (raw ?? "/__sunx").trim();
  if (!path || path === "/") return "/__sunx";
  const withLead = path.startsWith("/") ? path : `/${path}`;
  return withLead.endsWith("/") ? withLead.slice(0, -1) : withLead;
}

function createTraceMiddleware(collector: DevToolsCollector, basePath: string): HttpMiddleware {
  return {
    handle(ctx: HttpContext, next: HttpNext) {
      if (ctx.path === basePath || ctx.path.startsWith(`${basePath}/`)) {
        return next();
      }
      const started = performance.now();
      const record = (res: Response): Response => {
        collector.recordTrace({
          method: ctx.method,
          path: ctx.path,
          status: res.status,
          durationMs: performance.now() - started,
          requestId: res.headers.get("x-request-id") ?? undefined,
        });
        return res;
      };
      const out = next();
      return out instanceof Promise ? out.then(record) : record(out);
    },
  };
}

const DEVTOOLS_BASE = defineModule({ name: "DevToolsModule" });
const OPENAPI_EXCLUDE_META_KEY = Symbol.for("sunx:openapi:exclude") as MetadataKey<boolean>;

export class DevToolsModule {
  /**
   * Registers the development-only Sunx DevTools dashboard (`/__sunx`).
   * In `production`, returns an empty module with zero routes or middleware unless `allowInProduction: true`.
   */
  static forRoot(options: DevToolsOptions = {}): DynamicModule {
    const enabled = options.allowInProduction === true || process.env.NODE_ENV !== "production";
    if (!enabled) {
      return { module: DEVTOOLS_BASE };
    }

    const basePath = normalizeBasePath(options.path);
    const collector = new DevToolsCollector({
      maxTraces: options.maxTraces,
      maxLogs: options.maxLogs,
    });
    if (options.graph) collector.attachGraphProvider(options.graph);
    if (options.scheduler) collector.attachScheduler(options.scheduler);

    const traceMw = createTraceMiddleware(collector, basePath);
    const dashboardHtml = renderDevToolsHtml(basePath);
    const inFlightTriggers = new Set<string>();

    const DevToolsController = defineController(
      {
        name: "DevToolsController",
        path: basePath,
        metadata: [[OPENAPI_EXCLUDE_META_KEY, true]],
      },
      (r) => {
        // Attach trace middleware globally once routes compile via HttpServer reference
        r.get("/", () => html(dashboardHtml));
        r.get("/api/overview", (ctx) => {
          const server = getServerFromCtx(ctx);
          const mem = process.memoryUsage();
          return json({
            uptimeMs: Date.now() - collector.startedAt,
            memoryMiB: {
              rss: Number((mem.rss / 1024 ** 2).toFixed(2)),
              heapUsed: Number((mem.heapUsed / 1024 ** 2).toFixed(2)),
            },
            routeCount: server ? server.inspectRoutes().length : 0,
            gatewayCount: server ? server.gatewayPaths.length : 0,
            latency: collector.latencyStats(),
          });
        });
        r.get("/api/routes", (ctx) => {
          const server = getServerFromCtx(ctx);
          return json({
            routes: server ? server.inspectRoutes() : [],
            gateways: server ? server.gatewayPaths : [],
          });
        });
        r.get("/api/graph", () => json(collector.getGraph()));
        r.get("/api/traces", () => json({ traces: collector.traces() }));
        r.get("/api/logs", () => json({ logs: collector.logs() }));
        r.get("/api/schedules", async () => {
          const scheduler = collector.getScheduler();
          if (!scheduler) return json({ enabled: false, schedules: [] });
          return json({ enabled: true, schedules: await scheduler.list() });
        });
        r.post("/api/schedules/:id/trigger", async (ctx) => {
          const scheduler = collector.getScheduler();
          if (!scheduler) return json({ error: "No scheduler attached." }, { status: 404 });
          const id = ctx.params.id ?? "";
          if (inFlightTriggers.has(id)) {
            return json({ ok: false, id, skipped: true, reason: "in-flight" }, { status: 409 });
          }
          inFlightTriggers.add(id);
          try {
            const result = await scheduler.trigger(id);
            if (
              result &&
              typeof result === "object" &&
              "status" in result &&
              (result as { status?: unknown }).status === "skipped"
            ) {
              return json(
                {
                  ok: false,
                  id,
                  skipped: true,
                  reason: (result as { skipReason?: unknown }).skipReason ?? "skipped",
                },
                { status: 409 },
              );
            }
            return json({ ok: true, id });
          } catch (error) {
            const name = error instanceof Error ? error.name : "";
            if (name === "ScheduleNotFoundError") {
              return json(
                {
                  ok: false,
                  id,
                  error: error instanceof Error ? error.message : "Schedule not found.",
                },
                { status: 404 },
              );
            }
            if (name === "ScheduleFinishedError") {
              return json(
                {
                  ok: false,
                  id,
                  skipped: true,
                  reason: "finished",
                  error: error instanceof Error ? error.message : "Schedule already finished.",
                },
                { status: 409 },
              );
            }
            throw error;
          } finally {
            inFlightTriggers.delete(id);
          }
        });
        r.sse("/api/events", (ctx) => {
          const stream = new SseStream();
          const offAbort = ctx.onAbort(() => stream.close());
          const unsub = collector.subscribe((event) => {
            stream.send({ event: event.kind, data: JSON.stringify(event.entry) });
          });
          stream.onClose(() => {
            offAbort();
            unsub();
          });
          return stream;
        });
      },
    );

    const serverHolder: { current: HttpServer | undefined } = { current: undefined };
    const getServerFromCtx = (_ctx: HttpContext): HttpServer | undefined => serverHolder.current;

    // Auto-mount trace middleware symbol so HttpModule discovers it automatically
    const autoTraceMw = Object.assign(traceMw, {
      [Symbol.for("sunx:http:auto-middleware")]: { enabled: true, order: -100 },
    });

    return {
      module: DEVTOOLS_BASE,
      global: true,
      providers: [
        { provide: DEVTOOLS_COLLECTOR, useValue: collector },
        {
          provide: createToken<object>("sunx:devtools:wire"),
          inject: [MODULES],
          useFactory: (modules: ModuleRegistry) => ({
            onModuleInit() {
              const server = modules.settledSingletons?.().find((s) => s instanceof HttpServer) as
                HttpServer | undefined;
              if (!server) return;
              serverHolder.current = server;
              if (!options.graph) {
                collector.attachGraphProvider(() =>
                  (
                    serverHolder.current?.app as
                      { graph?: () => DependencyGraphSnapshot } | undefined
                  )?.graph?.(),
                );
              }
              try {
                server.use(autoTraceMw);
              } catch {
                // Already compiled (e.g. during certain unit test setups).
              }
            },
          }),
        },
        DevToolsController,
      ],
      exports: [DEVTOOLS_COLLECTOR],
    };
  }
}
