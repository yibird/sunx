import { InteractiveFlow, type FlowNode, type FlowScenario } from "../InteractiveFlow";
export {
  CacheMultiTierFlow,
  HttpShutdownFlow,
  ResiliencePipelineFlow,
  TracePropagationFlow,
} from "./ExtraFlows";
export {
  CircuitBreakerFlow,
  EmailPipelineFlow,
  IdempotencyStateFlow,
  ModuleBoundaryFlow,
  QueueJobLifecycleFlow,
  RpcDualModeFlow,
  ScheduleOverlapFlow,
  StorageArchitectureFlow,
} from "./ConceptFlows";

// ============================================================================
// 1. HTTP Request Lifecycle Flowchart
// ============================================================================

const HTTP_NODES_ZH: readonly FlowNode[] = [
  {
    id: "drain",
    step: "1",
    title: "Drain 停机排空门控",
    subtitle: "停机期间拦截新业务请求，自动放行 K8s /livez 探针",
    detail:
      "应用处于正常运行态时直接放行；调用 app.drain() / app.close() 进入排空期后，新业务请求立即返回 503 Service Unavailable（附 Connection: close 与 Retry-After: 1），而内置 healthCheck() 的存活探针（/livez）或 shutdown.allowDuringDrain() 匹配的请求会自动豁免。",
    apis: ["shutdown.drainDelay", "shutdown.allowDuringDrain", "healthCheck()"],
  },
  {
    id: "match",
    step: "2",
    title: "原生路由匹配",
    subtitle: "Bun.serve C++/Zig 路由表（或 app.inject 内存匹配）",
    detail:
      "启动期把所有 @Controller 编译为标准路由表直接交给 Bun.serve，运行时无 JS 路由开销。未命中路由（404、CORS OPTIONS 预检、根路径 /livez）在存在全局中间件或自定义 onError 时仍会进入 globalMiddleware；若二者都未配置则走极速 404 直出。",
    apis: ["Bun.serve({ routes })", "app.inject()", "prefix"],
  },
  {
    id: "global-mw",
    step: "3",
    title: "全局中间件进入（外 → 内）",
    subtitle: "按注册顺序执行：Tracing → Logger → CORS → 限流 → 幂等",
    detail:
      "按 HttpModuleOptions.middleware + app.use(...) 的顺序依次包裹 next()。httpLogging 与 httpTelemetry 在此阶段建立 AsyncLocalStorage 与 OTel Span，后续所有业务代码与 ErrorFilter 日志均自动携带 traceId / spanId / requestId。",
    apis: ["HttpModule.forRoot({ middleware })", "app.use()", "httpLogging()", "cors()"],
  },
  {
    id: "local-mw",
    step: "4",
    title: "Controller 与路由方法中间件",
    subtitle: "类级 @UseMiddleware → 方法级 @UseMiddleware",
    detail:
      "仅对当前控制器或单个端点生效（例如只给 /orders 挂载鉴权或角色守卫），使用 @UseMiddleware(...) 不会关闭全应用自动发现。未匹配路由（404 / OPTIONS）自动跳过本层。",
    apis: ["@UseMiddleware()", "ControllerEntry.middleware"],
  },
  {
    id: "terminal",
    step: "5",
    title: "终端执行（校验 → 处理器 → 响应归一化）",
    subtitle: "Standard Schema 校验 → Handler(input) → 统一 Response",
    detail:
      "按 params → query → headers → body 顺序校验（失败抛 400 HttpValidationError），随后调用控制器方法。返回值自动归一化：普通对象 → JSON、字符串 → text/plain、null/undefined → 204、POST 默认 201、SseStream 交给长连接表托管。",
    apis: ["defineRouteSchemas()", "Input<S, Path>", "RouteSchemas.limits", "SseStream"],
  },
  {
    id: "error-filter",
    step: "E",
    title: "内层 ErrorFilter 异常映射",
    subtitle: "位于中间件链最内层！日志保留 traceId，错误响应回流外层",
    branchLabel: "异常分支",
    detail:
      "处理器或校验抛错后在最内层立刻被捕获并交给 ErrorFilter.handleError(error, ctx) 映射为标准错误 Response。因为尚未退出外层中间件，500 日志仍带有完整 traceId/requestId，且 400/404/422/500 响应会继续经过外层中间件补齐 x-request-id 与 CORS 头！",
    apis: ["ErrorFilter", "HttpError", "NotFoundError", "onError"],
  },
  {
    id: "outbound",
    step: "6",
    title: "响应回流与出站收尾（内 → 外）",
    subtitle: "外层中间件写头/记耗时 → CookieJar 提交 → 释放 Scope",
    detail:
      "无论正常返回还是 ErrorFilter 映射的错误响应，都会沿 globalMiddleware 逆序回流（写入 x-request-id、CORS、记录最终状态码与 durationMs）。最后合并 CookieJar 的 Set-Cookie，取消超时时间轮，并在 finally 中释放请求级 ScopeContext（SSE 延迟至流关闭）。",
    apis: ["ctx.cookies", "ctx.onAbort()", "RequestTracker", "ScopeContext.dispose()"],
  },
];

const HTTP_SCENARIOS_ZH: readonly FlowScenario[] = [
  {
    id: "happy",
    label: "正常业务请求 (200)",
    summary:
      "标准 API 请求：依次通过路由、中间件、输入校验与控制器方法，响应回流写头并释放作用域。",
    path: ["drain", "match", "global-mw", "local-mw", "terminal", "outbound"],
    outcome: "success",
    outcomeBadge: "200 OK",
    notes: {
      terminal:
        "Zod/Valibot/TypeBox 校验通过，Handler 返回业务对象，自动序列化为 application/json。",
      outbound:
        "httpLogging 记录 status=200 与 durationMs，附加 x-request-id，提交 Cookie 并销毁请求作用域。",
    },
  },
  {
    id: "error",
    label: "校验或业务抛错 (400/422/500)",
    summary:
      "校验失败或业务抛异常时，在内层由 ErrorFilter 转成标准错误响应，再沿外层中间件完整回流！",
    path: ["drain", "match", "global-mw", "local-mw", "terminal", "error-filter", "outbound"],
    outcome: "error",
    outcomeBadge: "422 / 500",
    notes: {
      terminal: "输入校验抛 HttpValidationError(400) 或业务抛自定义 DomainError。",
      "error-filter":
        "在 AsyncLocalStorage 与 OTel Span 内部打印错误日志（含 traceId），并映射为 422/500 JSON Response。",
      outbound:
        "外层中间件拿到真实映射后的状态码（如 422 记为 client_error），并正常附加 x-request-id 与 CORS 响应头！",
    },
  },
  {
    id: "preflight",
    label: "404 / CORS OPTIONS 预检",
    summary:
      "未匹配到业务路由的请求依然进入 globalMiddleware：CORS 直接返回 204，其余 404 走 ErrorFilter。",
    path: ["drain", "match", "global-mw", "error-filter", "outbound"],
    outcome: "info",
    outcomeBadge: "204 / 404",
    notes: {
      match: "Bun 路由表未命中，进入 fetch 兜底并创建合成上下文（ctx.route.path = ''）。",
      "global-mw": "若挂载了 cors()，OPTIONS 预检在此直接返回 204；否则继续流向 ErrorFilter(404)。",
      "error-filter": "非预检的未知路径映射为统一格式 404 响应（支持自定义 ErrorFilter）。",
      outbound: "httpLogging / httpTelemetry 记录 route='<unmatched>'，404 扫描流量清晰可见。",
    },
  },
  {
    id: "draining",
    label: "K8s 停机排空 (503 vs /livez)",
    summary:
      "发版收到 SIGTERM 进入 draining 后，新业务流量直接 503 切走，而 /livez 存活探针自动豁免！",
    path: ["drain"],
    outcome: "warn",
    outcomeBadge: "503 Draining",
    notes: {
      drain:
        "普通业务请求在此立即返回 503（Connection: close）不进入后续管线；若请求为 /livez 或匹配 allowDuringDrain 则放行返回 200。",
    },
  },
  {
    id: "timeout",
    label: "请求超时 (504)",
    summary:
      "超过全局或路由级 timeout 时，共享时间轮触发 ctx.onAbort / ctx.signal 中止并返回 504。",
    path: ["drain", "match", "global-mw", "local-mw", "terminal", "outbound"],
    outcome: "error",
    outcomeBadge: "504 Timeout",
    notes: {
      terminal:
        "下游慢 I/O 未在时限内完成，RequestTracker 共享 250ms 时间轮以 HttpError(504) 中止 ctx.signal。",
      outbound:
        "被动 ctx.onAbort 通知 httpLogging / httpTelemetry 记录超时事件，返回 504 并释放作用域。",
    },
  },
];

const HTTP_NODES_EN: readonly FlowNode[] = [
  {
    id: "drain",
    step: "1",
    title: "Drain Gate",
    subtitle: "Rejects new business traffic with 503 during shutdown; exempts K8s /livez",
    detail:
      "Passes straight through while running. Once app.drain() / app.close() starts, new traffic receives 503 Service Unavailable (Connection: close, Retry-After: 1), while built-in healthCheck() liveness (/livez) and shutdown.allowDuringDrain() requests stay exempt.",
    apis: ["shutdown.drainDelay", "shutdown.allowDuringDrain", "healthCheck()"],
  },
  {
    id: "match",
    step: "2",
    title: "Native Route Match",
    subtitle: "Bun.serve C++/Zig route table (or in-memory app.inject matcher)",
    detail:
      "Controllers compile ahead of time onto Bun.serve's native route table with zero JS router overhead. Unmatched requests (404, CORS OPTIONS preflight, /livez) still run through globalMiddleware whenever middleware or custom onError is registered.",
    apis: ["Bun.serve({ routes })", "app.inject()", "prefix"],
  },
  {
    id: "global-mw",
    step: "3",
    title: "Global Middleware (Inbound)",
    subtitle: "Tracing → Logging → CORS → Rate Limit → Idempotency",
    detail:
      "Runs HttpModuleOptions.middleware and app.use(...) in order. httpLogging and httpTelemetry establish AsyncLocalStorage and OTel spans here so all downstream services and ErrorFilter logs inherit traceId / spanId / requestId.",
    apis: ["HttpModule.forRoot({ middleware })", "app.use()", "httpLogging()", "cors()"],
  },
  {
    id: "local-mw",
    step: "4",
    title: "Controller & Method Middleware",
    subtitle: "Class @UseMiddleware → Method @UseMiddleware",
    detail:
      "Scoped strictly to one controller or route method (such as auth/role guards) without disabling app-wide auto-discovery. Skipped automatically for unmatched routes.",
    apis: ["@UseMiddleware()", "ControllerEntry.middleware"],
  },
  {
    id: "terminal",
    step: "5",
    title: "Terminal (Validation → Handler → Normalize)",
    subtitle: "Standard Schema validation → Handler(input) → Response",
    detail:
      "Validates params → query → headers → body (throwing 400 HttpValidationError on failure), invokes the handler, and normalizes plain objects to JSON, strings to text/plain, null/undefined to 204, POST defaults to 201, and SseStream to managed connections.",
    apis: ["defineRouteSchemas()", "Input<S, Path>", "RouteSchemas.limits", "SseStream"],
  },
  {
    id: "error-filter",
    step: "E",
    title: "Inner ErrorFilter Mapping",
    subtitle: "Runs inside middleware! Preserves traceId and attaches response headers",
    branchLabel: "Error Path",
    detail:
      "Errors from validation or handlers are caught inside the innermost terminal and mapped by ErrorFilter.handleError(error, ctx). Because outer middleware hasn't unwound yet, logs retain traceId/requestId and error responses still receive x-request-id and CORS headers.",
    apis: ["ErrorFilter", "HttpError", "NotFoundError", "onError"],
  },
  {
    id: "outbound",
    step: "6",
    title: "Outbound Unwind & Cleanup",
    subtitle: "Middleware headers/metrics → CookieJar apply → Scope dispose",
    detail:
      "Both normal and ErrorFilter responses unwind outward through globalMiddleware (setting x-request-id, CORS, and recording real status + durationMs). Finally CookieJar commits Set-Cookie headers, timeouts clear, and request ScopeContext disposes.",
    apis: ["ctx.cookies", "ctx.onAbort()", "RequestTracker", "ScopeContext.dispose()"],
  },
];

const HTTP_SCENARIOS_EN: readonly FlowScenario[] = [
  {
    id: "happy",
    label: "Normal Request (200)",
    summary:
      "Standard API request flowing through route match, middleware, validation, handler, and outbound cleanup.",
    path: ["drain", "match", "global-mw", "local-mw", "terminal", "outbound"],
    outcome: "success",
    outcomeBadge: "200 OK",
    notes: {
      terminal:
        "Input passes Zod/Valibot/TypeBox validation; handler returns a plain object serialized as JSON.",
      outbound:
        "httpLogging records status=200 & durationMs, attaches x-request-id, applies cookies, and disposes scope.",
    },
  },
  {
    id: "error",
    label: "Validation / Domain Error (422/500)",
    summary:
      "Errors are mapped inside the middleware chain by ErrorFilter, then flow back through outer middleware!",
    path: ["drain", "match", "global-mw", "local-mw", "terminal", "error-filter", "outbound"],
    outcome: "error",
    outcomeBadge: "422 / 500",
    notes: {
      terminal:
        "Validation throws HttpValidationError(400) or business code throws a domain error.",
      "error-filter":
        "Logs inside active AsyncLocalStorage/OTel Span (preserving traceId) and maps to a standard Response.",
      outbound:
        "Outer middleware observes the true mapped status (e.g. 422) and still attaches x-request-id & CORS headers.",
    },
  },
  {
    id: "preflight",
    label: "404 / CORS OPTIONS Preflight",
    summary:
      "Unmatched requests still traverse globalMiddleware so cors() handles OPTIONS 204 and 404s hit ErrorFilter.",
    path: ["drain", "match", "global-mw", "error-filter", "outbound"],
    outcome: "info",
    outcomeBadge: "204 / 404",
    notes: {
      match:
        "No controller route matched; enters Bun.serve fetch fallback with synthetic route (path = '').",
      "global-mw":
        "cors() responds 204 immediately for preflight; regular 404s continue into ErrorFilter(404).",
      outbound:
        "httpLogging & httpTelemetry record route='<unmatched>' so 404 traffic stays observable.",
    },
  },
  {
    id: "draining",
    label: "K8s Drain (503 vs /livez)",
    summary:
      "After SIGTERM triggers draining, new traffic short-circuits with 503 while /livez remains exempt.",
    path: ["drain"],
    outcome: "warn",
    outcomeBadge: "503 Draining",
    notes: {
      drain:
        "Business traffic immediately gets 503 (Connection: close); /livez or allowDuringDrain() bypasses the gate cleanly.",
    },
  },
  {
    id: "timeout",
    label: "Request Timeout (504)",
    summary:
      "When execution exceeds timeoutMs, the shared wheel aborts ctx.signal and settles with 504.",
    path: ["drain", "match", "global-mw", "local-mw", "terminal", "outbound"],
    outcome: "error",
    outcomeBadge: "504 Timeout",
    notes: {
      terminal:
        "Slow I/O exceeds deadline; RequestTracker's shared 250ms wheel aborts ctx.signal with HttpError(504).",
      outbound:
        "Passive ctx.onAbort notifies logger & telemetry, responds 504, and disposes the scope.",
    },
  },
];

export function HttpRequestFlow({ lang = "zh" }: { lang?: "zh" | "en" }) {
  return (
    <InteractiveFlow
      lang={lang}
      title={
        lang === "zh"
          ? "HTTP 请求执行生命周期（可交互）"
          : "HTTP Request Execution Lifecycle (Interactive)"
      }
      subtitle={
        lang === "zh"
          ? "点击切换 5 种真实场景，查看 ErrorFilter 为什么放在最内层、404/CORS 如何流转以及停机排空如何放行探针"
          : "Switch between 5 real-world scenarios to trace inner ErrorFilter, 404/CORS preflight, and K8s draining"
      }
      nodes={lang === "zh" ? HTTP_NODES_ZH : HTTP_NODES_EN}
      scenarios={lang === "zh" ? HTTP_SCENARIOS_ZH : HTTP_SCENARIOS_EN}
    />
  );
}

// ============================================================================
// 2. Core Application Lifecycle Flowchart
// ============================================================================

const LIFECYCLE_NODES_ZH: readonly FlowNode[] = [
  {
    id: "config",
    step: "1",
    title: "加载并校验配置",
    subtitle: "config.* 文件合并 → 环境变量覆盖 → Schema 校验",
    detail:
      "app.init() 第一步执行 loadConfig()（或直接使用预加载的 ConfigReader），在任何业务单例创建前完成校验并注册内建 CONFIG Token。",
    apis: ["loadConfig()", "CONFIG", "ConfigReader"],
  },
  {
    id: "compile",
    step: "2",
    title: "编译模块与依赖图校验",
    subtitle: "检查可见性 exports、循环依赖与作用域泄漏",
    detail:
      "ModuleCompiler 扫描整个模块图：提前拦截 ProviderNotExportedError(SWC2007)、CircularDependencyError(SWC2005) 与 ScopeViolationError(SWC2012)，把接线错误消灭在上线前。",
    apis: ["defineModule()", "app.graph()", "overrides"],
  },
  {
    id: "init-hooks",
    step: "3",
    title: "创建单例 & onModuleInit()",
    subtitle: "按依赖顺序创建所有 eager Singleton 并连接底层资源",
    detail:
      "按拓扑依赖顺序实例化单例（如数据库池、Redis 连接），依次调用 onModuleInit()。此时对外端口尚未监听，不会有业务流量提前打进来。",
    apis: ["OnModuleInit", "app.init()"],
  },
  {
    id: "start-hooks",
    step: "4",
    title: "onApplicationBootstrap() → onApplicationReady()",
    subtitle: "路由编译、开启端口监听、启动队列消费者与定时任务",
    detail:
      "app.start() 先执行全部 bootstrap 钩子（如编译 HTTP 路由表），再执行 ready 钩子并触发 APPLICATION_LIFECYCLE.onReady() 回调，应用进入 running 状态对外服务。",
    apis: ["OnApplicationBootstrap", "OnApplicationReady", "APPLICATION_LIFECYCLE"],
  },
  {
    id: "shutdown",
    step: "5",
    title: "onApplicationShutdown() 停机排空",
    subtitle: "中止生命周期信号、停止接新流量并等待在途请求收尾",
    detail:
      "收到 SIGTERM 或调用 app.close() 后，同步中止 APPLICATION_LIFECYCLE.signal，按创建逆序调用 onApplicationShutdown()（HTTP 排空在途请求、Queue 停拉新任务、Scheduler 停发新 tick）。",
    apis: ["OnApplicationShutdown", "app.stop()", "app.close()"],
  },
  {
    id: "destroy",
    step: "6",
    title: "释放作用域 → onModuleDestroy() → 日志刷盘",
    subtitle: "清理活跃 Scope、逆序关闭底层连接并自动 flush 日志缓冲",
    detail:
      "依次释放所有尚未结束的 ScopeContext，按依赖逆序执行 onModuleDestroy() / dispose() / Symbol.asyncDispose() 关闭数据库和客户端，最后自动调用可选的 logger.flush() 确保停机日志完整落盘。",
    apis: ["OnModuleDestroy", "Disposable", "Symbol.asyncDispose", "closeTimeout"],
  },
  {
    id: "rollback",
    step: "R",
    title: "启动失败自动回滚",
    subtitle: "逆序销毁已创建的实例并释放作用域，绝不泄漏连接句柄",
    branchLabel: "回滚分支",
    detail:
      "无论在 init() 还是 start() 任意阶段抛错，Core 都会中止生命周期信号、关闭已开启作用域并逆序销毁先前已经成功创建的单例，然后把原始错误包装后抛出，应用进入 failed 状态。",
    apis: ["LifecycleError (SWC2009)", "AppError (SWC2010)"],
  },
];

const LIFECYCLE_SCENARIOS_ZH: readonly FlowScenario[] = [
  {
    id: "normal",
    label: "正常启动与优雅停机",
    summary: "先连库再监听端口，停机时先停接新流量、排空在途工作，再关连接池并自动刷盘日志。",
    path: ["config", "compile", "init-hooks", "start-hooks", "shutdown", "destroy"],
    outcome: "success",
    outcomeBadge: "running → stopped",
  },
  {
    id: "fail-init",
    label: "启动连库失败自动回滚",
    summary: "第 3 步某个服务初始化失败时，容器自动逆序清理前面已建好的连接池，绝不泄漏句柄。",
    path: ["config", "compile", "init-hooks", "rollback"],
    outcome: "error",
    outcomeBadge: "failed（已回滚）",
    notes: {
      "init-hooks": "例如 RedisPool 已初始化成功，但紧接着的 DatabasePool.onModuleInit() 抛错。",
      rollback: "自动触发 RedisPool.onModuleDestroy() / dispose()，清理完成后抛出 LifecycleError。",
    },
  },
  {
    id: "timeout",
    label: "停机超时兜底 (closeTimeout)",
    summary:
      "某个关闭钩子卡死超过 closeTimeout 时，抛出 ShutdownTimeoutError 标明卡住的阶段并强制释放容器引用。",
    path: ["config", "compile", "init-hooks", "start-hooks", "shutdown", "destroy"],
    outcome: "warn",
    outcomeBadge: "SWC2014 超时保护",
    notes: {
      shutdown:
        "若某服务排空卡死超过 options.closeTimeout，立即中止等待并抛出 ShutdownTimeoutError（携带 phase 与 timeout）。",
      destroy: "finally 块强制标记容器关闭并清空 EventBus，防止僵尸引用滞留内存。",
    },
  },
];

const LIFECYCLE_NODES_EN: readonly FlowNode[] = [
  {
    id: "config",
    step: "1",
    title: "Load & Validate Config",
    subtitle: "Merge config.* files → overlay env vars → validate schema",
    detail:
      "The first step of app.init() loads and validates configuration before constructing any business singleton, registering the built-in CONFIG token.",
    apis: ["loadConfig()", "CONFIG", "ConfigReader"],
  },
  {
    id: "compile",
    step: "2",
    title: "Compile & Validate Graph",
    subtitle: "Verify exports boundaries, cycles, and captive scopes",
    detail:
      "ModuleCompiler validates the entire dependency graph ahead of time — catching ProviderNotExportedError (SWC2007), CircularDependencyError (SWC2005), and ScopeViolationError (SWC2012) before boot.",
    apis: ["defineModule()", "app.graph()", "overrides"],
  },
  {
    id: "init-hooks",
    step: "3",
    title: "Create Singletons & onModuleInit()",
    subtitle: "Construct eager singletons in dependency order",
    detail:
      "Instantiates singletons bottom-up and runs onModuleInit() (e.g. opening DB/Redis pools) while no external traffic is accepted yet.",
    apis: ["OnModuleInit", "app.init()"],
  },
  {
    id: "start-hooks",
    step: "4",
    title: "onApplicationBootstrap() → onApplicationReady()",
    subtitle: "Compile routes, open HTTP port, start workers & schedules",
    detail:
      "app.start() runs all bootstrap hooks first, then ready hooks and APPLICATION_LIFECYCLE.onReady() listeners before transitioning to running.",
    apis: ["OnApplicationBootstrap", "OnApplicationReady", "APPLICATION_LIFECYCLE"],
  },
  {
    id: "shutdown",
    step: "5",
    title: "onApplicationShutdown() Drain",
    subtitle: "Abort lifecycle signal, stop new traffic, drain active work",
    detail:
      "Aborts APPLICATION_LIFECYCLE.signal and runs onApplicationShutdown() in reverse creation order so HTTP drains requests and Queue/Schedule stop pulling new jobs.",
    apis: ["OnApplicationShutdown", "app.stop()", "app.close()"],
  },
  {
    id: "destroy",
    step: "6",
    title: "Dispose Scopes → onModuleDestroy() → Logger Flush",
    subtitle: "Close active scopes, tear down connections, flush buffered logs",
    detail:
      "Disposes any remaining ScopeContext instances, runs onModuleDestroy() / dispose() / Symbol.asyncDispose() in reverse order, and safely invokes logger.flush?.() at the very end.",
    apis: ["OnModuleDestroy", "Disposable", "Symbol.asyncDispose", "closeTimeout"],
  },
  {
    id: "rollback",
    step: "R",
    title: "Automatic Startup Rollback",
    subtitle: "Disposes already-created providers in reverse order on failure",
    branchLabel: "Rollback",
    detail:
      "If any provider fails during init() or start(), Core aborts the lifecycle signal, closes open scopes, destroys earlier singletons in reverse order, and transitions to failed without leaking connections.",
    apis: ["LifecycleError (SWC2009)", "AppError (SWC2010)"],
  },
];

const LIFECYCLE_SCENARIOS_EN: readonly FlowScenario[] = [
  {
    id: "normal",
    label: "Normal Boot & Graceful Close",
    summary:
      "Dependencies connect before traffic starts; traffic drains before pools close and logs flush.",
    path: ["config", "compile", "init-hooks", "start-hooks", "shutdown", "destroy"],
    outcome: "success",
    outcomeBadge: "running → stopped",
  },
  {
    id: "fail-init",
    label: "Init Failure & Rollback",
    summary:
      "When a singleton fails during init(), previously created resources are torn down cleanly in reverse.",
    path: ["config", "compile", "init-hooks", "rollback"],
    outcome: "error",
    outcomeBadge: "failed (rolled back)",
    notes: {
      "init-hooks": "For example, RedisPool succeeded, then DatabasePool.onModuleInit() throws.",
      rollback:
        "Core automatically invokes RedisPool.onModuleDestroy()/dispose() before rethrowing LifecycleError.",
    },
  },
  {
    id: "timeout",
    label: "Shutdown Timeout Guard",
    summary:
      "If a hook stalls past closeTimeout, ShutdownTimeoutError reports the exact phase and cleans container refs.",
    path: ["config", "compile", "init-hooks", "start-hooks", "shutdown", "destroy"],
    outcome: "warn",
    outcomeBadge: "SWC2014 Guard",
    notes: {
      shutdown:
        "Stalled drain exceeds options.closeTimeout → throws ShutdownTimeoutError with phase & timeout metadata.",
      destroy: "finally marks container closed and clears EventBus so no references leak.",
    },
  },
];

export function AppLifecycleFlow({ lang = "zh" }: { lang?: "zh" | "en" }) {
  return (
    <InteractiveFlow
      lang={lang}
      title={
        lang === "zh"
          ? "应用生命周期与优雅停机流程（可交互）"
          : "Application Lifecycle & Teardown Flow (Interactive)"
      }
      subtitle={
        lang === "zh"
          ? "点击切换正常启停、启动回滚与关闭超时三种场景，查看每个钩子的准确触发时机"
          : "Explore normal startup/shutdown, automatic rollback on init errors, and closeTimeout protection"
      }
      nodes={lang === "zh" ? LIFECYCLE_NODES_ZH : LIFECYCLE_NODES_EN}
      scenarios={lang === "zh" ? LIFECYCLE_SCENARIOS_ZH : LIFECYCLE_SCENARIOS_EN}
    />
  );
}

// ============================================================================
// 3. Structured Logger 7-Stage Pipeline Flowchart
// ============================================================================

const LOGGER_NODES_ZH: readonly FlowNode[] = [
  {
    id: "gate",
    step: "1",
    title: "Level Gate 级别门控",
    subtitle: "支持动态 setLevel 与按包覆盖 packageLevels，零分配短路",
    detail:
      "第一时间检查当前级别与包级覆盖以及所有 Transport 的最低阈值；不满足直接 return，不读 ALS、不调 provider、零对象分配。",
    apis: ["setLevel()", "setPackageLevel()", "packageLevels"],
  },
  {
    id: "context",
    step: "2",
    title: "上下文组装与保留字段保护",
    subtitle: "base → AsyncLocalStorage → contextProviders → child → call",
    detail:
      "自动合并当前异步链路中的 requestId / traceId / spanId 与 OTel 活跃 Span。信封字段（timestamp/level/message/error）和权威追踪字段绝不被业务键覆盖，冲突业务键隔离保存（默认重命名为 ctx_*）。",
    apis: ["runWithLogContext()", "contextProviders", "RESERVED_LOG_FIELDS"],
  },
  {
    id: "serializers",
    step: "3",
    title: "Serializers 字段投影",
    subtitle: "内置 Error（含 cause 链 / AggregateError）+ Request / Response",
    detail:
      "在过滤与脱敏前把 Error、Web Request/Response 等复杂对象投影为纯数据对象，保留 name/message/code/stack/cause 而不消费流式 body。",
    apis: ["serializeError", "serializeRequest", "serializeResponse"],
  },
  {
    id: "filters",
    step: "4",
    title: "Filters 过滤 / 采样",
    subtitle: "返回 undefined 立即丢弃，省去后续脱敏与磁盘 I/O",
    detail:
      "按顺序执行用户过滤函数 (entry) => entry | undefined。非常适合按比例采样高频 2xx 日志或丢弃特定探针事件；异常自动隔离至 onError。",
    apis: ["options.filters", "onError"],
  },
  {
    id: "mask",
    step: "5",
    title: "单趟脱敏与安全清洗",
    subtitle: "23 项内置敏感字段 + 路径/正则脱敏 + 防循环引用/截断",
    detail:
      "一次深遍历同时完成敏感字段脱敏（password/token/authorization/cookie/apiKey 等 + */** 路径 + censor 回调）、祖先级真循环引用检测、maxDepth/maxStringLength 截断与 BigInt/Date/Map/Set 转换。",
    apis: ["DEFAULT_MASK_FIELDS", "mask.paths", "mask.censor", "sanitize"],
  },
  {
    id: "format",
    step: "6",
    title: "按传输端格式化（同引用复用）",
    subtitle: "扁平 jsonFormat()（Loki/ELK 友好）或彩色 prettyFormat()",
    detail:
      "支持为每个 Transport 单独指定格式（例如控制台 Pretty + 文件扁平 JSON）；多个 Transport 共享同一 formatter 引用时每条日志仅序列化一次。",
    apis: ["jsonFormat()", "prettyFormat()", "collisionStrategy"],
  },
  {
    id: "transports",
    step: "7",
    title: "多端旁路输出与故障隔离",
    subtitle: "Console / 轮转 File / Stream / Memory 各自独立隔离异常",
    detail:
      "每端独立按 transport.level 过滤并写入；FileTransport 采用追加写 + 微任务批量合并 + 大小/按天轮转 + maxFiles 清理。任意端抛错均隔离至 onError，绝不影响业务或其他端。",
    apis: ["ConsoleTransport", "FileTransport", "StreamTransport", "MemoryTransport"],
  },
];

const LOGGER_SCENARIOS_ZH: readonly FlowScenario[] = [
  {
    id: "prod",
    label: "生产 JSON 日志（含追踪+脱敏）",
    summary:
      "一条包含 password 与 error 的请求日志完整走完 7 步：自动注入 traceId、脱敏密码并同时输出到控制台和轮转文件。",
    path: ["gate", "context", "serializers", "filters", "mask", "format", "transports"],
    outcome: "success",
    outcomeBadge: "落盘成功",
    notes: {
      context:
        "从 AsyncLocalStorage 自动读取当前请求的 traceId / spanId / requestId，业务层零传参。",
      mask: "自动将 password、headers.authorization 替换为 [REDACTED]，同时保护 Error.details 内部敏感字段。",
      transports:
        "ConsoleTransport 输出 Pretty/JSON，FileTransport 微任务合并批量追加写入并在跨天或超限时安全轮转。",
    },
  },
  {
    id: "drop-level",
    label: "低级别 debug 零分配短路",
    summary:
      "线上 level='info' 时调用 logger.debug(...)，在第 1 步直接返回，零上下文读取、零堆分配。",
    path: ["gate"],
    outcome: "info",
    outcomeBadge: "0 分配短路",
    notes: {
      gate: "候选级别 debug(10) < 阈值 info(20)，函数立即 return；后续 6 步全部跳过。",
    },
  },
  {
    id: "drop-filter",
    label: "Filter 丢弃探针日志",
    summary: "高频健康检查日志在脱敏和 JSON 序列化之前被 Filter 丢弃，节省 CPU 与磁盘带宽。",
    path: ["gate", "context", "serializers", "filters"],
    outcome: "warn",
    outcomeBadge: "已过滤丢弃",
    notes: {
      filters:
        "过滤器匹配 path === '/health' 后返回 undefined，直接终止管线，不执行脱敏、JSON.stringify 和文件写入。",
    },
  },
  {
    id: "collision",
    label: "保留字段冲突保护",
    summary:
      "第三方回调体包含 { message: 'OK', requestId: 'ext-9' } 时，框架保护真实字段不丢失也不被覆盖。",
    path: ["gate", "context", "serializers", "filters", "mask", "format", "transports"],
    outcome: "info",
    outcomeBadge: "ctx_* 隔离",
    notes: {
      context:
        "识别出业务键 message 与 requestId 撞名，保留框架真实消息与权威 requestId，将业务值放入 collisions。",
      format:
        "扁平 JSON 输出保留顶层 message 与 requestId，同时把业务值安全展开为 ctx_message 与 ctx_requestId。",
    },
  },
];

const LOGGER_NODES_EN: readonly FlowNode[] = [
  {
    id: "gate",
    step: "1",
    title: "Level Gate",
    subtitle: "Dynamic setLevel + packageLevels override, zero-alloc exit",
    detail:
      "Immediately checks root level, per-package override, and minimum transport level. Drops disabled logs with zero ALS lookup and zero allocations.",
    apis: ["setLevel()", "setPackageLevel()", "packageLevels"],
  },
  {
    id: "context",
    step: "2",
    title: "Context Assembly & Field Protection",
    subtitle: "base → AsyncLocalStorage → contextProviders → child → call",
    detail:
      "Merges active requestId / traceId / spanId and OTel span context. Envelope fields (timestamp/level/message/error) and authoritative trace IDs can never be overwritten by business payloads.",
    apis: ["runWithLogContext()", "contextProviders", "RESERVED_LOG_FIELDS"],
  },
  {
    id: "serializers",
    step: "3",
    title: "Serializers",
    subtitle: "Built-in Error (cause chain / AggregateError) + Request / Response",
    detail:
      "Projects complex objects into plain data before filtering & redaction while preserving stacks, error codes, and cause chains without consuming streams.",
    apis: ["serializeError", "serializeRequest", "serializeResponse"],
  },
  {
    id: "filters",
    step: "4",
    title: "Filters & Sampling",
    subtitle: "Returning undefined drops early before redaction & I/O",
    detail:
      "Runs sequential (entry) => entry | undefined filters for health-probe dropping or sampling, isolating any thrown errors to onError.",
    apis: ["options.filters", "onError"],
  },
  {
    id: "mask",
    step: "5",
    title: "Single-Pass Redaction & Sanitize",
    subtitle: "23 default sensitive keys + paths/regex + cycle/depth guards",
    detail:
      "One deep pass redacts secrets (password/token/authorization/cookie/apiKey, */** paths, custom censor), breaks true ancestor cycles, enforces depth/string caps, and converts BigInt/Date/Map/Set.",
    apis: ["DEFAULT_MASK_FIELDS", "mask.paths", "mask.censor", "sanitize"],
  },
  {
    id: "format",
    step: "6",
    title: "Per-Transport Format (Cached)",
    subtitle: "Flat jsonFormat() (Loki/ELK-ready) or color prettyFormat()",
    detail:
      "Each transport can pick its own format (e.g. Pretty console + flat JSON file). Transports sharing the same formatter reference serialize only once per entry.",
    apis: ["jsonFormat()", "prettyFormat()", "collisionStrategy"],
  },
  {
    id: "transports",
    step: "7",
    title: "Isolated Transports",
    subtitle: "Console / Rotating File / Stream / Memory with strict isolation",
    detail:
      "Each transport filters by its own level and writes independently. FileTransport batches via microtasks, appends safely across restarts, rotates by size/day, and prunes maxFiles.",
    apis: ["ConsoleTransport", "FileTransport", "StreamTransport", "MemoryTransport"],
  },
];

const LOGGER_SCENARIOS_EN: readonly FlowScenario[] = [
  {
    id: "prod",
    label: "Prod JSON + Trace + Mask",
    summary:
      "Full 7-stage flow: attaches traceId from ALS, redacts secrets, and writes to both console and rotating file.",
    path: ["gate", "context", "serializers", "filters", "mask", "format", "transports"],
    outcome: "success",
    outcomeBadge: "Written",
  },
  {
    id: "drop-level",
    label: "Disabled Debug (0 Alloc)",
    summary:
      "logger.debug() under level='info' short-circuits immediately in Stage 1 with zero heap allocation.",
    path: ["gate"],
    outcome: "info",
    outcomeBadge: "0-Alloc Skip",
  },
  {
    id: "drop-filter",
    label: "Dropped by Filter",
    summary:
      "Noisy /health records drop at Stage 4 before redaction, JSON serialization, or file I/O.",
    path: ["gate", "context", "serializers", "filters"],
    outcome: "warn",
    outcomeBadge: "Dropped",
  },
  {
    id: "collision",
    label: "Reserved Key Collision",
    summary:
      "Payload fields like { message: 'OK', requestId: 'ext' } are isolated as ctx_message / ctx_requestId.",
    path: ["gate", "context", "serializers", "filters", "mask", "format", "transports"],
    outcome: "info",
    outcomeBadge: "ctx_* Safe",
  },
];

export function LoggerPipelineFlow({ lang = "zh" }: { lang?: "zh" | "en" }) {
  return (
    <InteractiveFlow
      lang={lang}
      title={
        lang === "zh"
          ? "结构化日志 7 步确定性管线（可交互）"
          : "7-Stage Structured Logger Pipeline (Interactive)"
      }
      subtitle={
        lang === "zh"
          ? "点击切换场景，直观查看零分配短路、Filter 早停、字段脱敏与保留键冲突保护发生在哪一步"
          : "Switch scenarios to see zero-alloc level gating, early filter drops, redaction, and collision protection"
      }
      nodes={lang === "zh" ? LOGGER_NODES_ZH : LOGGER_NODES_EN}
      scenarios={lang === "zh" ? LOGGER_SCENARIOS_ZH : LOGGER_SCENARIOS_EN}
    />
  );
}

// ============================================================================
// 4. Ops Golden Middleware & Cross-Module Distributed Trace Flow
// ============================================================================

const OPS_NODES_ZH: readonly FlowNode[] = [
  {
    id: "otel",
    step: "1",
    title: "httpTelemetry() 追踪与指标入口",
    subtitle: "提取入站 W3C traceparent，开启 OTel Server Span",
    detail:
      "位于整条中间件链最外层：从请求头提取上游 traceparent，激活 OpenTelemetry Span（telemetry.withSpan）并统计 http.server.requests / errors / duration。",
    apis: ["httpTelemetry()", "createOtelTelemetry()", "createPrometheusTelemetry()"],
  },
  {
    id: "log",
    step: "2",
    title: "httpLogging() 绑定日志上下文",
    subtitle: "自动复用外层 OTel traceId，写入 AsyncLocalStorage",
    detail:
      "检测并复用外层活跃 Span 的 traceId/spanId（不重复生成、不分裂链路），解析/生成安全 x-request-id，并把上下文绑定到 AsyncLocalStorage。",
    apis: ["httpLogging()", "updateLogContext()", "createOtelLogContextProvider()"],
  },
  {
    id: "edge",
    step: "3",
    title: "CORS / 安全头 / 健康探针",
    subtitle: "处理跨域预检、安全头与 /livez /readyz 探活",
    detail:
      "在业务限流与幂等之前处理安全响应头、CORS 预检和 K8s 探针，确保预检和探活既快又不受业务限流误伤。",
    apis: ["cors()", "securityHeaders()", "healthCheck()"],
  },
  {
    id: "resilience",
    step: "4",
    title: "httpResilience() 流量与弹性保护",
    subtitle: "限流 @RateLimit、舱壁 @Bulkhead、熔断 @CircuitBreaker",
    detail:
      "在进入幂等锁和业务前拦住突发洪峰，超限自动返回 429 + Retry-After，保护下游数据库与支付网关不被打垮。",
    apis: ["httpResilience()", "@RateLimit", "@CircuitBreaker", "RedisRateLimitStore"],
  },
  {
    id: "idempotency",
    step: "5",
    title: "IdempotencyMiddleware 幂等防重",
    subtitle: "SHA-256 指纹校验 + Redis Lua 原子锁 + 结果重放",
    detail:
      "按 Idempotency-Key 或自定义 key 抢占带 fencing token 的分布式锁；若同 key 重试且指纹一致，直接返回缓存响应（附 Idempotency-Replayed: true）跳过业务执行。",
    apis: ["@Idempotent", "IdempotencyMiddleware", "RedisIdempotencyStore"],
  },
  {
    id: "business",
    step: "6",
    title: "业务处理（Cache + 出站弹性 + Queue 入队）",
    subtitle: "单测/生产全自动带 traceId，入队自动透传 traceparent",
    detail:
      "Service 内调用 Cache.getOrSet、ResilienceRegistry 保护的外部支付网关，以及 Queue.enqueue()。通过 queueTraceInterceptor() 自动把当前 traceparent 与 x-request-id 写入 job.headers。",
    apis: ["Cache.getOrSet()", "ResilienceRegistry", "queueTraceInterceptor()"],
  },
  {
    id: "async-worker",
    step: "7",
    title: "异步 Worker（Queue → Storage → Email）",
    subtitle: "还原上游 traceId，子 spanId 串联全链路日志与邮件头",
    branchLabel: "跨进程异步",
    detail:
      "Worker 消费任务时由 queueTraceInterceptor() 自动还原上游 traceId 与 requestId 并生成新 spanId；后续归档收据到 Storage、通过 emailTraceHook() 发送邮件，整条异步链路日志用同一个 traceId 一键查清！",
    apis: ["withJobLogContext()", "Storage.put()", "emailTraceHook()", "emailTelemetry()"],
  },
];

const OPS_SCENARIOS_ZH: readonly FlowScenario[] = [
  {
    id: "e2e",
    label: "完整下单全链路追踪",
    summary:
      "从 HTTP 入口到异步 Queue Worker、Storage 归档与 Email 发信，整条同步 + 异步链路共享同一个 traceId。",
    path: ["otel", "log", "edge", "resilience", "idempotency", "business", "async-worker"],
    outcome: "success",
    outcomeBadge: "全链路同 traceId",
  },
  {
    id: "replay",
    label: "网络超时重试（幂等重放）",
    summary:
      "客户端携带相同 Idempotency-Key 重试时，在第 5 步直接从 Redis 重放上次成功响应，绝不重复扣款！",
    path: ["otel", "log", "edge", "resilience", "idempotency"],
    outcome: "info",
    outcomeBadge: "Idempotency-Replayed",
    notes: {
      idempotency:
        "命中已完成记录且请求指纹一致，直接返回缓存的 201 订单响应，彻底跳过业务扣款与队列入队。",
    },
  },
  {
    id: "throttled",
    label: "突发洪峰限流拦截 (429)",
    summary:
      "超出滑动窗口配额的恶意或突发流量在进入幂等锁与数据库前就被拦截，附带标准 RateLimit 与 Retry-After 头。",
    path: ["otel", "log", "edge", "resilience"],
    outcome: "warn",
    outcomeBadge: "429 Rate Limited",
    notes: {
      resilience:
        "RedisRateLimitStore 判定配额耗尽，抛出限流异常由内层 ErrorFilter 映射为 429 并保留完整日志追踪。",
    },
  },
  {
    id: "probe",
    label: "K8s /livez 探针短路",
    summary: "健康探针在第 3 步直接返回 200，绝不消耗限流配额、也不触碰 Redis 幂等锁与业务层。",
    path: ["otel", "log", "edge"],
    outcome: "success",
    outcomeBadge: "200 零配额消耗",
    notes: {
      otel: "配置 ignore: /livez|/readyz|/metrics 后自动跳过探针噪声 Span 与指标上报。",
      log: "配置 ignore 后跳过访问日志，避免探针刷屏。",
      edge: "healthCheck() 立即返回 200 OK，永不进入限流器与幂等层。",
    },
  },
];

const OPS_NODES_EN: readonly FlowNode[] = [
  {
    id: "otel",
    step: "1",
    title: "httpTelemetry() Tracing & Metrics",
    subtitle: "Extracts incoming W3C traceparent and activates OTel span",
    detail:
      "Sits outermost: extracts upstream traceparent headers, activates the OTel span via telemetry.withSpan, and records http.server.requests / errors / duration.",
    apis: ["httpTelemetry()", "createOtelTelemetry()", "createPrometheusTelemetry()"],
  },
  {
    id: "log",
    step: "2",
    title: "httpLogging() Log Correlation",
    subtitle: "Reuses outer OTel traceId and binds AsyncLocalStorage",
    detail:
      "Detects the active outer OTel traceId/spanId (never splitting the trace), validates/generates x-request-id, and binds request context into AsyncLocalStorage.",
    apis: ["httpLogging()", "updateLogContext()", "createOtelLogContextProvider()"],
  },
  {
    id: "edge",
    step: "3",
    title: "CORS / Security Headers / Probes",
    subtitle: "Handles preflight, security headers, and /livez /readyz",
    detail:
      "Processes browser preflight and Kubernetes health probes before business rate limiting or idempotency checks.",
    apis: ["cors()", "securityHeaders()", "healthCheck()"],
  },
  {
    id: "resilience",
    step: "4",
    title: "httpResilience() Traffic Protection",
    subtitle: "@RateLimit, @Bulkhead, @CircuitBreaker before business logic",
    detail:
      "Sheds excess bursts before reaching idempotency locks or databases, returning 429 + Retry-After automatically.",
    apis: ["httpResilience()", "@RateLimit", "@CircuitBreaker", "RedisRateLimitStore"],
  },
  {
    id: "idempotency",
    step: "5",
    title: "IdempotencyMiddleware Deduplication",
    subtitle: "SHA-256 fingerprint + Redis Lua fencing lock + replay",
    detail:
      "Acquires a fenced Redis lock on Idempotency-Key. Duplicate retries with matching fingerprint replay the cached response with Idempotency-Replayed: true and skip the handler.",
    apis: ["@Idempotent", "IdempotencyMiddleware", "RedisIdempotencyStore"],
  },
  {
    id: "business",
    step: "6",
    title: "Business Execution (Cache + Outbound + Queue)",
    subtitle: "Automatic traceId in all logs + traceparent injected on enqueue",
    detail:
      "Executes Cache.getOrSet, ResilienceRegistry-protected payment calls, and Queue.enqueue() — where queueTraceInterceptor() stamps traceparent + x-request-id automatically.",
    apis: ["Cache.getOrSet()", "ResilienceRegistry", "queueTraceInterceptor()"],
  },
  {
    id: "async-worker",
    step: "7",
    title: "Async Worker (Queue → Storage → Email)",
    subtitle: "Restores upstream traceId with child spanId across async boundary",
    branchLabel: "Async Boundary",
    detail:
      "queueTraceInterceptor() restores upstream traceId/requestId on the worker with a new child spanId; Storage archiving and emailTraceHook() delivery all share the exact same traceId.",
    apis: ["withJobLogContext()", "Storage.put()", "emailTraceHook()", "emailTelemetry()"],
  },
];

const OPS_SCENARIOS_EN: readonly FlowScenario[] = [
  {
    id: "e2e",
    label: "Full Order Trace (Sync + Async)",
    summary:
      "HTTP ingress through Cache, Queue Worker, Storage, and Email sharing one continuous W3C traceId.",
    path: ["otel", "log", "edge", "resilience", "idempotency", "business", "async-worker"],
    outcome: "success",
    outcomeBadge: "Unified traceId",
  },
  {
    id: "replay",
    label: "Client Retry (Idempotent Replay)",
    summary:
      "Retry with the same Idempotency-Key replays the cached response at Step 5 without double-charging.",
    path: ["otel", "log", "edge", "resilience", "idempotency"],
    outcome: "info",
    outcomeBadge: "Idempotency-Replayed",
    notes: {
      idempotency:
        "Fingerprint matches cached completed record — replays 201 response immediately and skips business logic.",
    },
  },
  {
    id: "throttled",
    label: "Burst Throttled (429)",
    summary:
      "Traffic exceeding the sliding window is rejected at Step 4 before touching locks or databases.",
    path: ["otel", "log", "edge", "resilience"],
    outcome: "warn",
    outcomeBadge: "429 Rate Limited",
  },
  {
    id: "probe",
    label: "K8s /livez Probe Short-Circuit",
    summary:
      "Health probes return 200 at Step 3 — never consuming rate-limit quota or touching Redis idempotency locks.",
    path: ["otel", "log", "edge"],
    outcome: "success",
    outcomeBadge: "200 Zero Quota",
    notes: {
      edge: "healthCheck() short-circuits immediately before httpResilience() and IdempotencyMiddleware.",
    },
  },
];

export function OpsGoldenChainFlow({ lang = "zh" }: { lang?: "zh" | "en" }) {
  return (
    <InteractiveFlow
      lang={lang}
      title={
        lang === "zh"
          ? "黄金中间件顺序与跨模块全链路流转（可交互）"
          : "Golden Middleware Order & Cross-Module Trace Flow (Interactive)"
      }
      subtitle={
        lang === "zh"
          ? "点击切换「完整下单」「幂等重试」「限流拦截」，直观理解各保护层为什么必须按此顺序排列"
          : "Switch between full checkout, idempotent replay, and rate-limited bursts to see why middleware order matters"
      }
      nodes={lang === "zh" ? OPS_NODES_ZH : OPS_NODES_EN}
      scenarios={lang === "zh" ? OPS_SCENARIOS_ZH : OPS_SCENARIOS_EN}
    />
  );
}
