import { InteractiveFlow, type FlowNode, type FlowScenario } from "../InteractiveFlow";

// ============================================================================
// 9. Module Boundary, Captive Dependency & Test Overrides Flow
// ============================================================================

const MODULE_NODES_ZH: readonly FlowNode[] = [
  {
    id: "consumer",
    step: "1",
    title: "调用方模块（例如 PaymentsModule）",
    subtitle: "通过 imports 引入 OrdersModule，声明需要注入的依赖",
    detail:
      "在 Sunx 中，每个业务模块默认都是「黑盒」：除非显式 imports 某个模块，否则完全看不到对方内部的任何 Provider。",
    apis: ["defineModule({ imports })", "@Injectable(...)"],
  },
  {
    id: "exports-gate",
    step: "2",
    title: "编译期 exports 边界门控",
    subtitle: "检查目标 Token 是否已列入提供方模块的 exports 白名单",
    detail:
      "app.init() 编译模块图时，逐条验证每个跨模块依赖。只要目标存在于被导入模块中但未导出，立刻抛出 ProviderNotExportedError，彻底杜绝绕过 Service 直接偷用别家 Repository。",
    apis: ["exports: [OrderService]", "ProviderNotExportedError"],
  },
  {
    id: "scope-gate",
    step: "3",
    title: "编译期作用域与循环依赖校验",
    subtitle: "阻断 Singleton → Scoped 捕获依赖与循环依赖",
    detail:
      "静态检查整条依赖链（含穿透 Transient 与 useAlias）：如果全局单例试图注入请求级 Scoped 服务，立即抛出 ScopeViolationError，防止线上跨租户数据串号。",
    apis: ["scope: 'scoped'", "ScopeViolationError", "CircularDependencyError"],
  },
  {
    id: "override-hook",
    step: "4",
    title: "测试期 overrides 替换（可选）",
    subtitle: "不改一行生产代码，直接把真实客户端替换成内存假对象",
    branchLabel: "仅测试启用",
    detail:
      "createApp(RootModule, { overrides: [...] }) 在不破坏模块封装边界的前提下，将目标模块内的支付网关、数据库或 Redis 替换为 Mock，实现毫秒级离线单测。",
    apis: ["createApp(root, { overrides })"],
  },
  {
    id: "inject-ok",
    step: "5",
    title: "安全完成依赖注入",
    subtitle: "按拓扑顺序实例化并注入到构造函数，零运行时反射开销",
    detail:
      "通过全部编译期检查后，容器按依赖拓扑序实例化 Provider 并直接注入，上线后不再有「运行时才发现找不到依赖」的惊吓。",
    apis: ["app.get()", "app.resolve()", "app.graph()"],
  },
];

const MODULE_SCENARIOS_ZH: readonly FlowScenario[] = [
  {
    id: "valid",
    label: "合法注入（已导出 Service）",
    summary: "PaymentsModule 注入 OrdersModule 显式 exports 的 OrderService：编译期全绿放行！",
    path: ["consumer", "exports-gate", "scope-gate", "inject-ok"],
    outcome: "success",
    outcomeBadge: "安全放行",
  },
  {
    id: "private-blocked",
    label: "越权注入私有 Repo（被拦截）",
    summary:
      "PaymentsModule 企图直接注入未导出的 OrderRepository：启动期当场抛出 ProviderNotExportedError！",
    path: ["consumer", "exports-gate"],
    outcome: "error",
    outcomeBadge: "未导出拦截",
    notes: {
      "exports-gate":
        "OrderRepository 是 OrdersModule 的私有实现细节，未列入 exports，编译器直接拒绝启动并给出清晰修复提示。",
    },
  },
  {
    id: "captive-blocked",
    label: "捕获依赖 Singleton→Scoped",
    summary: "全局单例 OrderService 错误依赖了请求级 TenantContext：编译期提前阻断跨租户串号风险！",
    path: ["consumer", "exports-gate", "scope-gate"],
    outcome: "error",
    outcomeBadge: "作用域违规拦截",
    notes: {
      "scope-gate":
        "若允许单例持有请求级上下文，请求 A 的租户信息会永久泄漏给请求 B；Sunx 在启动前即阻断此漏洞。",
    },
  },
  {
    id: "test-override",
    label: "单测零入侵 overrides 替换",
    summary: "集成测试通过 overrides 替换真实的 StripeGateway，无需改动任何业务模块代码。",
    path: ["consumer", "exports-gate", "scope-gate", "override-hook", "inject-ok"],
    outcome: "info",
    outcomeBadge: "Mock 注入成功",
    notes: {
      "override-hook":
        "仅替换目标 Provider 的实现，仍保留所有模块边界与作用域校验，确保测试与生产架构 100% 一致。",
    },
  },
];

const MODULE_NODES_EN: readonly FlowNode[] = [
  {
    id: "consumer",
    step: "1",
    title: "Consumer Module (e.g., PaymentsModule)",
    subtitle: "Imports OrdersModule and declares constructor dependencies",
    detail:
      "Every Sunx module is encapsulated by default: a consumer cannot see any provider inside another module unless it imports that module explicitly.",
    apis: ["defineModule({ imports })", "@Injectable(...)"],
  },
  {
    id: "exports-gate",
    step: "2",
    title: "Compile-Time exports Boundary Gate",
    subtitle: "Verifies the requested token is listed in provider's exports",
    detail:
      "During app.init(), ModuleCompiler checks every cross-module reference. Requesting a private provider throws ProviderNotExportedError before boot.",
    apis: ["exports: [OrderService]", "ProviderNotExportedError"],
  },
  {
    id: "scope-gate",
    step: "3",
    title: "Scope & Cycle Static Check",
    subtitle: "Blocks Singleton → Scoped captive dependencies & cycles",
    detail:
      "Walks the full graph (through Transient and useAlias) and rejects Singleton → Scoped leaks with ScopeViolationError before traffic arrives.",
    apis: ["scope: 'scoped'", "ScopeViolationError", "CircularDependencyError"],
  },
  {
    id: "override-hook",
    step: "4",
    title: "Test overrides Substitution (Optional)",
    subtitle: "Swap real external clients with fakes without touching app code",
    branchLabel: "Tests Only",
    detail:
      "createApp(RootModule, { overrides }) substitutes providers cleanly for fast offline integration tests while preserving all boundary checks.",
    apis: ["createApp(root, { overrides })"],
  },
  {
    id: "inject-ok",
    step: "5",
    title: "Safe Dependency Injection",
    subtitle: "Instantiates in topological order with zero runtime reflection",
    detail:
      "Once every check passes, providers are wired deterministically so missing-dependency surprises never happen in production.",
    apis: ["app.get()", "app.resolve()", "app.graph()"],
  },
];

const MODULE_SCENARIOS_EN: readonly FlowScenario[] = [
  {
    id: "valid",
    label: "Valid Exported Service",
    summary:
      "PaymentsModule injects OrderService exported by OrdersModule — passes all checks cleanly.",
    path: ["consumer", "exports-gate", "scope-gate", "inject-ok"],
    outcome: "success",
    outcomeBadge: "Allowed",
  },
  {
    id: "private-blocked",
    label: "Private Repository Blocked",
    summary:
      "Attempting to inject non-exported OrderRepository fails immediately at boot with ProviderNotExportedError.",
    path: ["consumer", "exports-gate"],
    outcome: "error",
    outcomeBadge: "Not Exported",
  },
  {
    id: "captive-blocked",
    label: "Captive Scope Blocked",
    summary:
      "Singleton depending on request-scoped TenantContext is blocked before boot with ScopeViolationError.",
    path: ["consumer", "exports-gate", "scope-gate"],
    outcome: "error",
    outcomeBadge: "Scope Violation",
  },
  {
    id: "test-override",
    label: "Test Override Mock",
    summary:
      "Integration tests swap real StripeGateway via overrides without modifying production modules.",
    path: ["consumer", "exports-gate", "scope-gate", "override-hook", "inject-ok"],
    outcome: "info",
    outcomeBadge: "Mock Wired",
  },
];

export function ModuleBoundaryFlow({ lang = "zh" }: { lang?: "zh" | "en" }) {
  return (
    <InteractiveFlow
      lang={lang}
      title={
        lang === "zh"
          ? "模块边界、捕获依赖与测试替换流程（可交互）"
          : "Module Boundaries, Scope Checks & Test Overrides (Interactive)"
      }
      subtitle={
        lang === "zh"
          ? "切换合法注入、越权访问私有 Repo、捕获依赖与测试 overrides，3 秒看懂 Sunx 的显式封装防线"
          : "Switch scenarios to see how Sunx blocks private leaks and captive dependencies at boot while supporting clean test overrides"
      }
      nodes={lang === "zh" ? MODULE_NODES_ZH : MODULE_NODES_EN}
      scenarios={lang === "zh" ? MODULE_SCENARIOS_ZH : MODULE_SCENARIOS_EN}
    />
  );
}

// ============================================================================
// 10. Idempotency State Machine & Fencing Token Flow
// ============================================================================

const IDEMPOTENCY_NODES_ZH: readonly FlowNode[] = [
  {
    id: "key-extract",
    step: "1",
    title: "提取 Idempotency-Key 与计算 SHA-256 指纹",
    subtitle: "按 Method + Path + Request Body 计算请求内容摘要",
    detail:
      "中间件读取请求头 Idempotency-Key（必填或可选配置），并对请求方法和请求体计算 SHA-256 指纹，用于后续识别「同一个 Key 被恶意改成不同金额/参数」。",
    apis: ["@Idempotent()", "IdempotencyMiddleware", "computeRequestFingerprint()"],
  },
  {
    id: "lock-acquire",
    step: "2",
    title: "原子抢锁（Redis Lua + 栅栏令牌 Fencing Token）",
    subtitle: "单条原子操作检查历史状态，或抢占 in_progress 锁并颁发唯一 token",
    detail:
      "Store 以原子方式检查该 Key：若不存在则写入 in_progress 状态并生成唯一 lockToken（栅栏令牌）；若已存在则根据状态进入重放、冲突或指纹篡改分支。",
    apis: ["IdempotencyStore.acquire()", "RedisIdempotencyStore"],
  },
  {
    id: "fingerprint-check",
    step: "3",
    title: "指纹比对 & 并发态分流",
    subtitle: "指纹不同 → 422 篡改拒绝；仍在执行 → 409 并发冲突；已完成 → 跳过业务",
    branchLabel: "重复 Key 分支",
    detail:
      "只要发现存储记录里的 fingerprint 与本次请求不一致，立刻拒绝 422（IdempotencyPayloadMismatchError）；若指纹一致且仍在执行，返回 409（IdempotencyConflictError）；若已完成则直接重放上次成功响应！",
    apis: ["422 PayloadMismatch", "409 Conflict", "Idempotency-Replayed: true"],
  },
  {
    id: "execute",
    step: "4",
    title: "执行真实业务逻辑（例如扣款 / 创建订单）",
    subtitle: "仅首次抢锁成功的请求才会真正进入 Controller 处理器",
    detail:
      "业务代码正常执行扣款、落库等写操作。执行期间其它相同 Key 的并发请求都会在第 3 步被挡在门外，绝不会出现双扣。",
    apis: ["Controller Handler", "IdempotencyService.execute()"],
  },
  {
    id: "commit-or-release",
    step: "5",
    title: "校验栅栏令牌 → 保存响应快照 / 异常释放锁",
    subtitle: "成功（2xx）凭 lockToken 原子提交快照；5xx / 抛错自动解锁允许重试",
    detail:
      "只有携带匹配 lockToken 的持锁者才能把结果写成 completed（防止慢节点在锁过期后覆盖新请求的结果！）。若业务抛出异常或返回非缓存状态码，框架凭 token 释放锁，让客户端修复后能用同一 Key 重试。",
    apis: ["store.complete(key, token, ...)", "store.release(key, token)"],
  },
];

const IDEMPOTENCY_SCENARIOS_ZH: readonly FlowScenario[] = [
  {
    id: "first-ok",
    label: "首次下单成功 (201)",
    summary:
      "用户第一次点击支付：抢占原子锁拿到 fencing token → 扣款落库 → 凭 token 保存 201 响应快照。",
    path: ["key-extract", "lock-acquire", "execute", "commit-or-release"],
    outcome: "success",
    outcomeBadge: "201 首次落库",
  },
  {
    id: "replay",
    label: "网络超时重试（安全重放）",
    summary:
      "客户端没收到上次响应，用相同 Idempotency-Key 和相同 Body 重试：直接返回上次保存的 201，零重复扣款！",
    path: ["key-extract", "lock-acquire", "fingerprint-check"],
    outcome: "info",
    outcomeBadge: "Idempotency-Replayed: true",
    notes: {
      "fingerprint-check":
        "状态为 completed 且 SHA-256 指纹完全一致 → 直接重放缓存响应并附加 Idempotency-Replayed: true，彻底跳过第 4 步扣款。",
    },
  },
  {
    id: "tamper",
    label: "同 Key 改金额（422 拦截）",
    summary: "用已经支付 ¥100 的旧 Key 发起 ¥9999 的请求：SHA-256 指纹不匹配，直接拦截防篡改！",
    path: ["key-extract", "lock-acquire", "fingerprint-check"],
    outcome: "error",
    outcomeBadge: "422 指纹不匹配",
    notes: {
      "fingerprint-check":
        "比对请求体 SHA-256 指纹不一致，抛出 IdempotencyPayloadMismatchError，映射为 HTTP 422。",
    },
  },
  {
    id: "concurrent",
    label: "手抖双击并发（409 冲突）",
    summary:
      "第一次请求还在扣款中，50ms 后第二次相同请求到达：立刻返回 409 Conflict + Retry-After。",
    path: ["key-extract", "lock-acquire", "fingerprint-check"],
    outcome: "warn",
    outcomeBadge: "409 处理中冲突",
    notes: {
      "fingerprint-check":
        "记录处于 in_progress 且指纹一致 → 立即返回 409 Conflict，告知客户端稍后重试，不会并发执行两次。",
    },
  },
  {
    id: "fail-release",
    label: "下游异常（释放锁可重试）",
    summary:
      "支付通道暂时超时抛错：框架凭 fencing token 原子释放锁，客户端稍后可用原 Key 重新成功下单。",
    path: ["key-extract", "lock-acquire", "execute", "commit-or-release"],
    outcome: "warn",
    outcomeBadge: "已解锁可重试",
    notes: {
      "commit-or-release":
        "捕获异常后仅当 lockToken 匹配才删除 in_progress 锁，避免误删别人的锁，同时允许后续安全重试。",
    },
  },
];

const IDEMPOTENCY_NODES_EN: readonly FlowNode[] = [
  {
    id: "key-extract",
    step: "1",
    title: "Extract Key & Compute SHA-256 Fingerprint",
    subtitle: "Hashes HTTP method, path, and request body",
    detail:
      "Reads Idempotency-Key and hashes the request payload with SHA-256 so reusing the same key with a modified amount/payload is immediately detected.",
    apis: ["@Idempotent()", "IdempotencyMiddleware", "computeRequestFingerprint()"],
  },
  {
    id: "lock-acquire",
    step: "2",
    title: "Atomic Lock Acquire (Redis Lua + Fencing Token)",
    subtitle: "Checks existing state or locks in_progress with a unique token",
    detail:
      "Atomically checks the key in the store: inserts an in_progress lock with a unique lockToken (fencing token) on first sight, or returns the existing state.",
    apis: ["IdempotencyStore.acquire()", "RedisIdempotencyStore"],
  },
  {
    id: "fingerprint-check",
    step: "3",
    title: "Fingerprint & Duplicate State Branch",
    subtitle: "Mismatch → 422; in_progress → 409; completed → instant replay",
    branchLabel: "Duplicate Key Path",
    detail:
      "Different fingerprint throws 422; matching fingerprint while in_progress throws 409 Conflict; matching fingerprint when completed replays the saved 2xx response.",
    apis: ["422 PayloadMismatch", "409 Conflict", "Idempotency-Replayed: true"],
  },
  {
    id: "execute",
    step: "4",
    title: "Run Business Handler (Charge / Create Order)",
    subtitle: "Only the lock winner ever executes side effects",
    detail:
      "Executes the real database write or payment charge safely once while duplicate callers are blocked at Step 3.",
    apis: ["Controller Handler", "IdempotencyService.execute()"],
  },
  {
    id: "commit-or-release",
    step: "5",
    title: "Verify Fencing Token → Commit or Release",
    subtitle: "2xx saves response under token; errors release lock for safe retry",
    detail:
      "Only the holder of the matching lockToken can commit completed state (preventing slow zombies from overwriting newer runs). On error, releases the lock cleanly.",
    apis: ["store.complete(key, token, ...)", "store.release(key, token)"],
  },
];

const IDEMPOTENCY_SCENARIOS_EN: readonly FlowScenario[] = [
  {
    id: "first-ok",
    label: "First Charge (201)",
    summary: "Acquires atomic lock + fencing token → runs payment → commits 201 snapshot.",
    path: ["key-extract", "lock-acquire", "execute", "commit-or-release"],
    outcome: "success",
    outcomeBadge: "201 Committed",
  },
  {
    id: "replay",
    label: "Timeout Retry (Replay)",
    summary:
      "Same key + same body replays the cached 201 immediately with Idempotency-Replayed: true.",
    path: ["key-extract", "lock-acquire", "fingerprint-check"],
    outcome: "info",
    outcomeBadge: "Idempotency-Replayed",
  },
  {
    id: "tamper",
    label: "Modified Payload (422)",
    summary: "Reusing a key with a different amount fails SHA-256 verification and returns 422.",
    path: ["key-extract", "lock-acquire", "fingerprint-check"],
    outcome: "error",
    outcomeBadge: "422 Mismatch",
  },
  {
    id: "concurrent",
    label: "Double-Click Race (409)",
    summary: "Second simultaneous request sees in_progress and immediately gets 409 Conflict.",
    path: ["key-extract", "lock-acquire", "fingerprint-check"],
    outcome: "warn",
    outcomeBadge: "409 In Progress",
  },
  {
    id: "fail-release",
    label: "Upstream Error (Unlock)",
    summary:
      "Exception releases the lock using the fencing token so the client can safely retry later.",
    path: ["key-extract", "lock-acquire", "execute", "commit-or-release"],
    outcome: "warn",
    outcomeBadge: "Unlocked for Retry",
  },
];

export function IdempotencyStateFlow({ lang = "zh" }: { lang?: "zh" | "en" }) {
  return (
    <InteractiveFlow
      lang={lang}
      title={
        lang === "zh"
          ? "幂等状态机与栅栏令牌流转（可交互）"
          : "Idempotency State Machine & Fencing Token Flow (Interactive)"
      }
      subtitle={
        lang === "zh"
          ? "点击切换「首次下单」「超时重放」「篡改拦截」「并发双击」和「失败解锁」，一图看透防重复扣款全过程"
          : "Switch between first charge, timeout replay, payload tampering, double-click race, and error unlock"
      }
      nodes={lang === "zh" ? IDEMPOTENCY_NODES_ZH : IDEMPOTENCY_NODES_EN}
      scenarios={lang === "zh" ? IDEMPOTENCY_SCENARIOS_ZH : IDEMPOTENCY_SCENARIOS_EN}
    />
  );
}

// ============================================================================
// 11. Circuit Breaker 3-State Machine Flow
// ============================================================================

const BREAKER_NODES_ZH: readonly FlowNode[] = [
  {
    id: "closed",
    step: "1",
    title: "Closed（闭合正常态）",
    subtitle: "像家里的保险丝正常通电：放行全部请求并统计失败率",
    detail:
      "所有请求正常发往下游，熔断器在滑动窗口内持续记录成功/失败次数。只要调用量未达到 minimumCalls 或失败率低于阈值，就一直保持 Closed。",
    apis: ["failureRateThreshold", "minimumCalls", "slidingWindowSize"],
  },
  {
    id: "trip",
    step: "2",
    title: "触发跳闸判定（达到阈值）",
    subtitle: "失败率超线或连续失败达标，瞬间拉闸断电",
    detail:
      "当窗口内样本数 >= minimumCalls 且失败比例 >= failureRateThreshold（或连续失败 >= failureThreshold）时，立即从 Closed 切换为 Open 并启动冷却计时器。",
    apis: ["failureThreshold", "openDurationMs", "RESILIENCE_EVENTS.CircuitStateChanged"],
  },
  {
    id: "open",
    step: "3",
    title: "Open（熔断断开态 — 快速失败）",
    subtitle: "冷却期内拒绝一切请求，微秒级直接抛出 CircuitOpenError",
    detail:
      "不再把流量打到已经过载崩溃的下游服务，既给下游喘息恢复的时间，也让本服务免于等待 30 秒超时而被拖垮；可配合最外层 fallback 返回降级兜底值。",
    apis: ["CircuitOpenError", "fallback()"],
  },
  {
    id: "half-open",
    step: "4",
    title: "Half-Open（半开探针态）",
    subtitle: "冷却期 openDurationMs 到期后，放行少量试探请求",
    branchLabel: "探针恢复期",
    detail:
      "只允许 halfOpenMaxCalls（如 3 个）请求穿过并测试下游是否已恢复；其余并发请求依然被快速拒绝。若探针全部成功则恢复 Closed，只要有探针失败就立刻退回 Open 重新冷却！",
    apis: ["halfOpenMaxCalls", "breaker.state"],
  },
];

const BREAKER_SCENARIOS_ZH: readonly FlowScenario[] = [
  {
    id: "healthy",
    label: "下游健康（保持 Closed）",
    summary: "失败率远低于阈值，请求始终畅通无阻。",
    path: ["closed"],
    outcome: "success",
    outcomeBadge: "Closed 正常通行",
  },
  {
    id: "trip-open",
    label: "下游雪崩跳闸（Closed → Open）",
    summary: "支付网关异常飙升至 60% 失败率 → 熔断器跳闸进入 Open，新请求微秒级快速失败！",
    path: ["closed", "trip", "open"],
    outcome: "error",
    outcomeBadge: "Open 快速失败",
  },
  {
    id: "recover",
    label: "冷却后探测恢复（→ Half-Open → Closed）",
    summary:
      "15 秒冷却结束后进入 Half-Open 放行 3 个探针全部成功 → 自动复位为 Closed 恢复全量流量！",
    path: ["open", "half-open", "closed"],
    outcome: "success",
    outcomeBadge: "恢复 Closed",
    notes: {
      "half-open": "放行 3 个探针请求全部 200 OK，确认下游已恢复健康。",
      closed: "清空旧失败统计，重新接管全部正常流量。",
    },
  },
  {
    id: "reopen",
    label: "探针失败再次熔断（Half-Open → Open）",
    summary: "冷却结束后放行的试探请求依然超时 → 立刻退回 Open，开始新一轮冷却，防止二次打垮下游。",
    path: ["open", "half-open", "open"],
    outcome: "warn",
    outcomeBadge: "退回 Open 冷却",
  },
];

const BREAKER_NODES_EN: readonly FlowNode[] = [
  {
    id: "closed",
    step: "1",
    title: "Closed (Healthy)",
    subtitle: "All calls flow normally while sliding-window stats are tracked",
    detail:
      "Requests reach the upstream as usual. The breaker stays Closed as long as failure rate stays below threshold or call count is below minimumCalls.",
    apis: ["failureRateThreshold", "minimumCalls", "slidingWindowSize"],
  },
  {
    id: "trip",
    step: "2",
    title: "Threshold Tripped",
    subtitle: "Failure rate or consecutive failures exceed limit",
    detail:
      "Transitions atomically from Closed to Open and starts the openDurationMs cooldown timer.",
    apis: ["failureThreshold", "openDurationMs", "RESILIENCE_EVENTS.CircuitStateChanged"],
  },
  {
    id: "open",
    step: "3",
    title: "Open (Fast-Fail)",
    subtitle: "Rejects all calls in microseconds with CircuitOpenError",
    detail:
      "Stops hammering an unhealthy dependency and prevents thread/connection exhaustion while outer fallback returns a safe degraded response.",
    apis: ["CircuitOpenError", "fallback()"],
  },
  {
    id: "half-open",
    step: "4",
    title: "Half-Open (Recovery Probe)",
    subtitle: "Allows a limited number of trial requests after cooldown",
    branchLabel: "Trial Probes",
    detail:
      "Admits up to halfOpenMaxCalls probes to test upstream recovery. All succeeding closes the circuit; any failure immediately re-opens it.",
    apis: ["halfOpenMaxCalls", "breaker.state"],
  },
];

const BREAKER_SCENARIOS_EN: readonly FlowScenario[] = [
  {
    id: "healthy",
    label: "Healthy (Stays Closed)",
    summary: "Failures stay below threshold — every call passes through normally.",
    path: ["closed"],
    outcome: "success",
    outcomeBadge: "Closed",
  },
  {
    id: "trip-open",
    label: "Outage Trips Breaker",
    summary: "Failure ratio spikes past 50% — circuit opens and sheds traffic in microseconds.",
    path: ["closed", "trip", "open"],
    outcome: "error",
    outcomeBadge: "Open Fast-Fail",
  },
  {
    id: "recover",
    label: "Probe Succeeds (Recovers)",
    summary: "Cooldown expires → Half-Open probes succeed → circuit resets cleanly to Closed.",
    path: ["open", "half-open", "closed"],
    outcome: "success",
    outcomeBadge: "Recovered Closed",
  },
  {
    id: "reopen",
    label: "Probe Fails (Re-Opens)",
    summary: "Trial call still fails — circuit snaps back to Open for another cooldown window.",
    path: ["open", "half-open", "open"],
    outcome: "warn",
    outcomeBadge: "Back to Open",
  },
];

export function CircuitBreakerFlow({ lang = "zh" }: { lang?: "zh" | "en" }) {
  return (
    <InteractiveFlow
      lang={lang}
      title={
        lang === "zh"
          ? "熔断器三态机流转（可交互）"
          : "Circuit Breaker 3-State Machine (Interactive)"
      }
      subtitle={
        lang === "zh"
          ? "像家里的空气开关一样理解熔断器：点击切换跳闸、探针恢复与二次断开场景"
          : "Understand circuit breaking like a household fuse: trace tripping, cooldown probes, recovery, and re-opening"
      }
      nodes={lang === "zh" ? BREAKER_NODES_ZH : BREAKER_NODES_EN}
      scenarios={lang === "zh" ? BREAKER_SCENARIOS_ZH : BREAKER_SCENARIOS_EN}
    />
  );
}

// ============================================================================
// 12. Storage Architecture & Presigned Direct Upload Flow
// ============================================================================

const STORAGE_NODES_ZH: readonly FlowNode[] = [
  {
    id: "manager",
    step: "1",
    title: "StorageManager 多磁盘路由",
    subtitle: "按业务选择 public / private / archive 等命名磁盘",
    detail:
      "通过 StorageManager.disk('public') 或默认 Storage 注入，将公开头像、私有合同与临时文件路由到不同的驱动后端，业务代码完全无感。",
    apis: ["StorageManager.disk()", "Storage.scope(prefix)"],
  },
  {
    id: "guard",
    step: "2",
    title: "Storage 安全与前缀门面",
    subtitle: "键规范化、防 ../ 逃逸、命名空间前缀隔离、maxObjectSize 防 OOM",
    detail:
      "所有读写先经门面统一校验：拦截非法 Key（StorageKeyError）、在流式上传边读边计字节超过 maxObjectSize 立刻中断（StorageSizeLimitError）、自动补全 MIME 并触发旁路 StorageObserver。",
    apis: ["normalizeStorageKey()", "maxObjectSize", "StorageObserver"],
  },
  {
    id: "driver",
    step: "3",
    title: "底层 StorageDriver 执行",
    subtitle: "Memory / Local（原子写+软链防护）/ S3（Bun 原生 S3Client）/ 自定义驱动",
    detail:
      "LocalStorageDriver 逐段校验符号链接防逃逸并采用「写临时文件 + rename」原子落盘；S3StorageDriver 直接调用 Bun 原生 C++/Zig S3Client 支持 AWS S3 / R2 / MinIO / 阿里云 OSS。",
    apis: ["LocalStorageDriver", "S3StorageDriver", "StorageDriver"],
  },
  {
    id: "presign",
    step: "4",
    title: "预签名 URL 客户端直传（S3 专属快通道）",
    subtitle: "后端仅签发限时 URL，浏览器大文件直接 PUT 到对象存储，零服务器带宽占用",
    branchLabel: "大文件直传",
    detail:
      "调用 storage.presign(key, { method: 'PUT', expiresInSeconds: 300 }) 在服务端生成签名链接，前端直接把几百 MB 视频传给 S3/R2，完全不经过应用服务器内存与带宽！",
    apis: ["storage.presign()", "StoragePresignOptions"],
  },
];

const STORAGE_SCENARIOS_ZH: readonly FlowScenario[] = [
  {
    id: "stream-put",
    label: "流式上传落盘（Local / S3）",
    summary: "请求体以 ReadableStream 边校验大小上限边流式写入后端，全程低内存占用。",
    path: ["manager", "guard", "driver"],
    outcome: "success",
    outcomeBadge: "流式原子写入",
  },
  {
    id: "direct-upload",
    label: "S3 预签名浏览器直传",
    summary: "后端签发 5 分钟 PUT 预签名 URL，客户端大文件直传 S3/R2，不占应用带宽。",
    path: ["manager", "guard", "presign"],
    outcome: "info",
    outcomeBadge: "零后端带宽",
  },
  {
    id: "blocked-attack",
    label: "非法路径 / 超大文件拦截",
    summary:
      "恶意 ../../etc/passwd 或超过 maxObjectSize 的上传在门面层直接拒掉，绝不触碰底层磁盘。",
    path: ["manager", "guard"],
    outcome: "error",
    outcomeBadge: "StorageKeyError / StorageSizeLimitError",
  },
];

const STORAGE_NODES_EN: readonly FlowNode[] = [
  {
    id: "manager",
    step: "1",
    title: "StorageManager Multi-Disk Router",
    subtitle: "Routes calls to named disks like public / private / archive",
    detail:
      "Select disks via manager.disk('public') or create isolated sub-views with storage.scope('avatars') without coupling business code to drivers.",
    apis: ["StorageManager.disk()", "Storage.scope(prefix)"],
  },
  {
    id: "guard",
    step: "2",
    title: "Storage Security & Guard Facade",
    subtitle: "Key normalization, prefix isolation, streaming maxObjectSize guard",
    detail:
      "Validates keys (rejecting traversal with StorageKeyError), enforces maxObjectSize while streaming (StorageSizeLimitError), infers MIME types, and emits zero-key-leak telemetry.",
    apis: ["normalizeStorageKey()", "maxObjectSize", "StorageObserver"],
  },
  {
    id: "driver",
    step: "3",
    title: "Pluggable StorageDriver Execution",
    subtitle: "Memory / Local (atomic write + symlink guard) / Bun-native S3 / Custom",
    detail:
      "LocalStorageDriver verifies every path segment against symlink escapes and writes atomically via temp+rename; S3StorageDriver runs on Bun.S3Client.",
    apis: ["LocalStorageDriver", "S3StorageDriver", "StorageDriver"],
  },
  {
    id: "presign",
    step: "4",
    title: "Presigned Direct Upload / Download",
    subtitle: "Backend signs a time-limited URL; clients transfer directly with S3/R2",
    branchLabel: "Direct Transfer",
    detail:
      "storage.presign(key, { method: 'PUT', expiresInSeconds: 300 }) offloads large file bandwidth completely from your API servers.",
    apis: ["storage.presign()", "StoragePresignOptions"],
  },
];

const STORAGE_SCENARIOS_EN: readonly FlowScenario[] = [
  {
    id: "stream-put",
    label: "Streaming Upload (Local / S3)",
    summary: "Streams bytes through maxObjectSize checks directly into atomic Local or S3 storage.",
    path: ["manager", "guard", "driver"],
    outcome: "success",
    outcomeBadge: "Atomic Stream Write",
  },
  {
    id: "direct-upload",
    label: "S3 Presigned Browser Upload",
    summary: "Issues a short-lived PUT URL so browsers upload large files straight to S3/R2.",
    path: ["manager", "guard", "presign"],
    outcome: "info",
    outcomeBadge: "Zero Server Bandwidth",
  },
  {
    id: "blocked-attack",
    label: "Traversal / Oversize Blocked",
    summary:
      "Malicious ../ paths or oversized streams are stopped at the facade before touching disk.",
    path: ["manager", "guard"],
    outcome: "error",
    outcomeBadge: "StorageKeyError / StorageSizeLimitError",
  },
];

export function StorageArchitectureFlow({ lang = "zh" }: { lang?: "zh" | "en" }) {
  return (
    <InteractiveFlow
      lang={lang}
      title={
        lang === "zh"
          ? "对象存储分层与直传流程（可交互）"
          : "Object Storage Layers & Presigned Flow (Interactive)"
      }
      subtitle={
        lang === "zh"
          ? "点击切换流式上传、S3 预签名直传与安全拦截场景，直观理解 Storage 门面与驱动的分工"
          : "Switch scenarios to compare streaming writes, presigned direct uploads, and security enforcement"
      }
      nodes={lang === "zh" ? STORAGE_NODES_ZH : STORAGE_NODES_EN}
      scenarios={lang === "zh" ? STORAGE_SCENARIOS_ZH : STORAGE_SCENARIOS_EN}
    />
  );
}

// ============================================================================
// 13. Queue Job Lifecycle, Retry Backoff & DLQ Flow
// ============================================================================

const QUEUE_NODES_ZH: readonly FlowNode[] = [
  {
    id: "enqueue",
    step: "1",
    title: "Producer 入队（Queue.enqueue）",
    subtitle: "序列化负载、拦截器注入 traceparent、可选延迟/优先级/jobId 去重",
    detail:
      "调用 queue.enqueue() 时先触发 QueueInterceptor.onEnqueue 自动注入追踪头，再检验驱动 capabilities（不支持的能力当场抛 QueueCapabilityError，绝不静默伪造）。",
    apis: ["queue.enqueue()", "enqueueBatch()", "QueueInterceptor.onEnqueue"],
  },
  {
    id: "broker",
    step: "2",
    title: "驱动队列缓冲与调度",
    subtitle: "Memory / Bun 原生 Redis Streams / BullMQ / RabbitMQ",
    detail:
      "持久化存储任务信封；延迟任务等到 availableAt 到期后转为可执行，重复 jobId 自动返回 deduplicated: true。",
    apis: ["RedisQueueDriver", "BullMQQueueDriver", "RabbitMQQueueDriver"],
  },
  {
    id: "worker",
    step: "3",
    title: "Worker 消费（独立 Job Scope + 超时信号）",
    subtitle: "按 concurrency 并发拉取，为每条任务创建独立 ScopeContext 与 AbortSignal",
    detail:
      "先通过 QueueInterceptor.wrapExecution 还原上游 traceId，再创建 kind: 'job' 作用域并调用 @Process 处理器；任务结束自动释放作用域资源。",
    apis: ["@Processor()", "@Process()", "job.scope", "job.signal"],
  },
  {
    id: "ack",
    step: "4",
    title: "成功确认（ack）",
    subtitle: "标记任务 completed，发布 queue.job.completed 事件",
    detail: "处理器正常返回后调用 delivery.ack()，更新统计快照并释放并发槽位。",
    apis: ["QUEUE_EVENTS.JobCompleted"],
  },
  {
    id: "retry",
    step: "5",
    title: "退避重试（nack + backoff）",
    subtitle: "按 fixed / exponential + jitter 计算延迟后重新投递",
    branchLabel: "可恢复失败",
    detail:
      "当 attempt < maxAttempts 且非 UnrecoverableJobError 时，调用 nack({ requeue: true, delayMs }) 进入退避重试，避免雪崩式重试打垮下游。",
    apis: ["QueueBackoffOptions", "calculateBackoffDelay()"],
  },
  {
    id: "dlq",
    step: "6",
    title: "死信队列（DLQ）与人工重放",
    subtitle: "重试耗尽或抛出 UnrecoverableJobError 自动移入死信，支持一键重放",
    branchLabel: "终态兜底",
    detail:
      "保留完整原始负载、头部与失败原因供排查；修复 Bug 或下游恢复后，调用 queue.replayDeadLetter(id) 即可重新入队执行。",
    apis: ["UnrecoverableJobError", "listDeadLetters()", "replayDeadLetter()"],
  },
];

const QUEUE_SCENARIOS_ZH: readonly FlowScenario[] = [
  {
    id: "ok",
    label: "正常异步消费成功",
    summary: "入队携带 traceparent → Worker 独立作用域消费 → ack 完成，全程自动释放资源。",
    path: ["enqueue", "broker", "worker", "ack"],
    outcome: "success",
    outcomeBadge: "completed",
  },
  {
    id: "retry-ok",
    label: "瞬时抖动 → 指数退避重试成功",
    summary: "第 1 次执行超时或网络失败 → 按指数退避 + 抖动延迟重投 → 第 2 次成功 ack！",
    path: ["enqueue", "broker", "worker", "retry", "broker", "worker", "ack"],
    outcome: "info",
    outcomeBadge: "重试后成功",
  },
  {
    id: "dead-letter",
    label: "不可恢复错误 → 直入死信 + 重放",
    summary: "业务抛出 UnrecoverableJobError（如收件人邮箱非法）跳过无效重试直接进死信队列待排查。",
    path: ["enqueue", "broker", "worker", "dlq"],
    outcome: "error",
    outcomeBadge: "dead-lettered",
    notes: {
      dlq: "无需白白重试 5 次；排查修复后可通过 replayDeadLetter(id) 精准重放。",
    },
  },
];

const QUEUE_NODES_EN: readonly FlowNode[] = [
  {
    id: "enqueue",
    step: "1",
    title: "Producer Enqueue (Queue.enqueue)",
    subtitle: "Serializes payload, stamps traceparent, validates capabilities",
    detail:
      "Runs QueueInterceptor.onEnqueue to attach trace headers and checks driver.capabilities upfront (throwing QueueCapabilityError if unsupported).",
    apis: ["queue.enqueue()", "enqueueBatch()", "QueueInterceptor.onEnqueue"],
  },
  {
    id: "broker",
    step: "2",
    title: "Broker Storage & Scheduling",
    subtitle: "Memory / Bun-native Redis Streams / BullMQ / RabbitMQ",
    detail:
      "Durably stores envelopes, holds delayed jobs until availableAt, and deduplicates matching jobIds.",
    apis: ["RedisQueueDriver", "BullMQQueueDriver", "RabbitMQQueueDriver"],
  },
  {
    id: "worker",
    step: "3",
    title: "Worker Execution (Job Scope + AbortSignal)",
    subtitle: "Runs with per-job ScopeContext, timeout signal & trace restore",
    detail:
      "Restores trace context via wrapExecution, allocates a kind: 'job' ScopeContext, invokes @Process handler, and disposes scope cleanly.",
    apis: ["@Processor()", "@Process()", "job.scope", "job.signal"],
  },
  {
    id: "ack",
    step: "4",
    title: "Acknowledge (ack)",
    subtitle: "Marks job completed and emits queue.job.completed",
    detail: "Confirms successful processing and frees the concurrency slot.",
    apis: ["QUEUE_EVENTS.JobCompleted"],
  },
  {
    id: "retry",
    step: "5",
    title: "Backoff Retry (nack + requeue)",
    subtitle: "Re-queues with fixed / exponential backoff + jitter",
    branchLabel: "Transient Error",
    detail:
      "When attempt < maxAttempts and error is recoverable, schedules a delayed retry cleanly.",
    apis: ["QueueBackoffOptions", "calculateBackoffDelay()"],
  },
  {
    id: "dlq",
    step: "6",
    title: "Dead-Letter Queue (DLQ) & Replay",
    subtitle: "Captures exhausted or UnrecoverableJobError jobs for replay",
    branchLabel: "Terminal Safety",
    detail:
      "Retains payload, headers, and failure reason; replay anytime with queue.replayDeadLetter(id).",
    apis: ["UnrecoverableJobError", "listDeadLetters()", "replayDeadLetter()"],
  },
];

const QUEUE_SCENARIOS_EN: readonly FlowScenario[] = [
  {
    id: "ok",
    label: "Normal Job Completion",
    summary: "Enqueued with trace headers → processed in isolated job scope → acknowledged.",
    path: ["enqueue", "broker", "worker", "ack"],
    outcome: "success",
    outcomeBadge: "completed",
  },
  {
    id: "retry-ok",
    label: "Transient Error → Backoff Retry",
    summary: "Attempt 1 fails → exponential backoff + jitter requeue → Attempt 2 succeeds.",
    path: ["enqueue", "broker", "worker", "retry", "broker", "worker", "ack"],
    outcome: "info",
    outcomeBadge: "Succeeded on Retry",
  },
  {
    id: "dead-letter",
    label: "Unrecoverable → Straight to DLQ",
    summary:
      "Throwing UnrecoverableJobError bypasses retries and moves straight to the Dead-Letter Queue.",
    path: ["enqueue", "broker", "worker", "dlq"],
    outcome: "error",
    outcomeBadge: "dead-lettered",
  },
];

export function QueueJobLifecycleFlow({ lang = "zh" }: { lang?: "zh" | "en" }) {
  return (
    <InteractiveFlow
      lang={lang}
      title={
        lang === "zh"
          ? "后台任务全生命周期与重试/死信流转（可交互）"
          : "Background Job Lifecycle, Retries & DLQ (Interactive)"
      }
      subtitle={
        lang === "zh"
          ? "点击切换正常消费、指数退避重试与不可恢复死信场景，直观理解每条任务的完整归宿"
          : "Switch between normal completion, backoff retry, and dead-letter routing to trace every job state"
      }
      nodes={lang === "zh" ? QUEUE_NODES_ZH : QUEUE_NODES_EN}
      scenarios={lang === "zh" ? QUEUE_SCENARIOS_ZH : QUEUE_SCENARIOS_EN}
    />
  );
}

// ============================================================================
// 14. Schedule Trigger, Overlap Policy & Cooperative Timeout Flow
// ============================================================================

const SCHEDULE_NODES_ZH: readonly FlowNode[] = [
  {
    id: "trigger",
    step: "1",
    title: "定时触发（Cron / Interval / Once / 手动）",
    subtitle: "由 Bun 原生 Cron 与定时器按 IANA 时区精确唤醒",
    detail:
      "支持 @Cron（标准 5 字段与 CronExpression）、@Interval、@Once 以及测试/运维时的手动 scheduler.trigger(id)。",
    apis: ["@Cron()", "@Interval()", "@Once()", "scheduler.trigger()"],
  },
  {
    id: "overlap-gate",
    step: "2",
    title: "重叠与并发门控（overlap & maxConcurrent）",
    subtitle: "上一次还没跑完时：skip 直接跳过，allow 按并发上限放行",
    detail:
      "默认 overlap: 'skip' 彻底杜绝慢任务堆积引发内存雪崩；需要并发跑批时可设 overlap: 'allow' 并通过 maxConcurrent 设硬上限。",
    apis: ["overlap: 'skip' | 'allow'", "maxConcurrent", "SCHEDULE_EVENTS.Skipped"],
  },
  {
    id: "wrap",
    step: "3",
    title: "wrapExecution 执行包装层",
    subtitle: "注入独立 W3C traceId、AsyncLocalStorage 或分布式互斥锁守卫",
    detail:
      "环绕每次任务执行，默认可接入 @sunxjs/logger 的 scheduleTraceWrapper() 或自定义组合包装器；异常完全隔离不影响主流程。",
    apis: ["wrapExecution", "scheduleTraceWrapper()"],
  },
  {
    id: "run",
    step: "4",
    title: "执行任务主体（携带 AbortSignal）",
    subtitle: "超时或应用停机时通过 context.signal 通知任务体面收尾",
    detail:
      "单次执行超过 timeout 毫秒时，调度器同步触发 context.signal.abort() 并记录 ScheduleTimeoutError，让慢 SQL / fetch 及时取消而不挂死进程。",
    apis: ["context.signal", "timeout", "ScheduleTimeoutError"],
  },
  {
    id: "settle",
    step: "5",
    title: "结果结算、统计更新与 onError 告警",
    subtitle: "更新 ScheduleStats 快照、派发事件总线并路由失败告警",
    detail:
      "无论成功、失败还是超时，都会冻结记录 ScheduleRunResult、刷新 runs/succeeded/failed/timedOut 统计，并在出错时旁路触发 onError。",
    apis: ["onError", "scheduler.get(id)", "SCHEDULE_EVENTS"],
  },
];

const SCHEDULE_SCENARIOS_ZH: readonly FlowScenario[] = [
  {
    id: "ok",
    label: "准点触发正常完成",
    summary:
      "Cron 按 IANA 时区唤醒 → 无重叠放行 → wrapExecution 开启新 Trace → 任务完成并记录耗时。",
    path: ["trigger", "overlap-gate", "wrap", "run", "settle"],
    outcome: "success",
    outcomeBadge: "succeeded",
  },
  {
    id: "overlap-skip",
    label: "前次未完 → overlap 跳过",
    summary: "上分钟的对账还在运行，新 tick 到达时在第 2 步直接 skip 并计数，绝不无限堆积！",
    path: ["trigger", "overlap-gate"],
    outcome: "warn",
    outcomeBadge: "skipped（防堆积）",
    notes: {
      "overlap-gate":
        "activeRuns >= 1 且 overlap='skip' → 递增 stats.skipped 并派发 schedule.skipped 事件，保护进程内存。",
    },
  },
  {
    id: "timeout",
    label: "执行超时 → AbortSignal 取消",
    summary: "任务超过 timeout 上限：中止 context.signal、记录 timed-out 并回调 onError 发出告警。",
    path: ["trigger", "overlap-gate", "wrap", "run", "settle"],
    outcome: "error",
    outcomeBadge: "timed-out + onError",
    notes: {
      run: "timeout 到期触发 context.signal.abort()，下游 fetch/循环感知 signal.aborted 后立即退出。",
      settle: "回调 onError({ timedOut: true, error }) 路由告警通知。",
    },
  },
];

const SCHEDULE_NODES_EN: readonly FlowNode[] = [
  {
    id: "trigger",
    step: "1",
    title: "Schedule Trigger (Cron / Interval / Once / Manual)",
    subtitle: "Fired via Bun-native Cron / timers in IANA timezones",
    detail:
      "Supports @Cron, @Interval, @Once, dynamic scheduler.add(), and deterministic manual scheduler.trigger(id).",
    apis: ["@Cron()", "@Interval()", "@Once()", "scheduler.trigger()"],
  },
  {
    id: "overlap-gate",
    step: "2",
    title: "Overlap & Concurrency Gate",
    subtitle: "skip drops overlapping ticks; allow caps via maxConcurrent",
    detail:
      "Default overlap: 'skip' prevents unbounded backlog accumulation; set overlap: 'allow' + maxConcurrent when parallel runs are desired.",
    apis: ["overlap: 'skip' | 'allow'", "maxConcurrent", "SCHEDULE_EVENTS.Skipped"],
  },
  {
    id: "wrap",
    step: "3",
    title: "wrapExecution Hook",
    subtitle: "Binds fresh W3C traceId, ALS context, or leader-lock guard",
    detail:
      "Wraps every run cleanly with scheduleTraceWrapper() or custom composed wrappers with full error isolation.",
    apis: ["wrapExecution", "scheduleTraceWrapper()"],
  },
  {
    id: "run",
    step: "4",
    title: "Task Execution (with AbortSignal)",
    subtitle: "Cooperatively cancels on timeout or graceful shutdown",
    detail:
      "When timeout expires, aborts context.signal and records ScheduleTimeoutError so slow I/O stops cleanly.",
    apis: ["context.signal", "timeout", "ScheduleTimeoutError"],
  },
  {
    id: "settle",
    step: "5",
    title: "Stats Update, Events & onError",
    subtitle: "Records ScheduleRunResult, updates stats, alerts on failure",
    detail:
      "Updates ScheduleStats, emits SCHEDULE_EVENTS, and fires non-blocking onError alerts on failure or timeout.",
    apis: ["onError", "scheduler.get(id)", "SCHEDULE_EVENTS"],
  },
];

const SCHEDULE_SCENARIOS_EN: readonly FlowScenario[] = [
  {
    id: "ok",
    label: "Normal Scheduled Run",
    summary:
      "Fires on time → passes overlap gate → runs inside wrapExecution → settles with stats.",
    path: ["trigger", "overlap-gate", "wrap", "run", "settle"],
    outcome: "success",
    outcomeBadge: "succeeded",
  },
  {
    id: "overlap-skip",
    label: "Previous Still Running (Skip)",
    summary:
      "Drops the overlapping tick at Step 2 instead of queueing up unbounded memory backlog.",
    path: ["trigger", "overlap-gate"],
    outcome: "warn",
    outcomeBadge: "skipped",
  },
  {
    id: "timeout",
    label: "Timeout → AbortSignal Cancel",
    summary: "Exceeds timeout → aborts context.signal → records timed-out and alerts via onError.",
    path: ["trigger", "overlap-gate", "wrap", "run", "settle"],
    outcome: "error",
    outcomeBadge: "timed-out",
  },
];

export function ScheduleOverlapFlow({ lang = "zh" }: { lang?: "zh" | "en" }) {
  return (
    <InteractiveFlow
      lang={lang}
      title={
        lang === "zh"
          ? "定时任务触发、防重叠与超时取消流程（可交互）"
          : "Schedule Trigger, Overlap Guard & Timeout Flow (Interactive)"
      }
      subtitle={
        lang === "zh"
          ? "点击切换正常执行、前次未完防重叠跳过与超时协作取消场景"
          : "Switch between normal runs, overlap skipping, and cooperative timeout cancellation"
      }
      nodes={lang === "zh" ? SCHEDULE_NODES_ZH : SCHEDULE_NODES_EN}
      scenarios={lang === "zh" ? SCHEDULE_SCENARIOS_ZH : SCHEDULE_SCENARIOS_EN}
    />
  );
}

// ============================================================================
// 15. Email Validation, Staging Guard, Retry & Transport Pipeline Flow
// ============================================================================

const EMAIL_NODES_ZH: readonly FlowNode[] = [
  {
    id: "template",
    step: "1",
    title: "模板渲染与 XSS 转义（可选）",
    subtitle: "sendTemplate() 执行注册模板，escapeHtml() 防止 HTML 注入",
    detail:
      "将强类型业务数据渲染为 { subject, text, html, headers }，支持 React Email / MJML 或轻量纯函数模板，支持发信时覆盖字段。",
    apis: ["sendTemplate()", "registerTemplate()", "escapeHtml()"],
  },
  {
    id: "validate",
    step: "2",
    title: "规范化与 CRLF 头注入防线",
    subtitle: "拦截 \\r\\n / \\0 恶意主题与头、校验附件数量与总字节上限",
    detail:
      "在触碰任何网络传输器之前，严格清洗邮箱格式、拒绝包含回车换行符的头注入攻击（EmailValidationError），并限制 maxAttachments 与 maxTotalAttachmentBytes。",
    apis: ["EmailValidationError", "maxAttachments", "maxTotalAttachmentBytes"],
  },
  {
    id: "staging",
    step: "3",
    title: "预发安全拦截（overrideTo）& onBeforeSend",
    subtitle: "测试环境自动重定向全部收件人，钩子自动注入 traceparent",
    detail:
      "配置 overrideTo 后，所有发往真实客户的邮件都会被重定向到测试邮箱（原地址记录在 X-Sunx-Original-* 头），彻底杜绝预发误发事故；随后 onBeforeSend 自动附加追踪头并二次校验 CRLF。",
    apis: ["overrideTo", "onBeforeSend", "emailTraceHook()"],
  },
  {
    id: "retry",
    step: "4",
    title: "选择性退避重试 & 传输器投递",
    subtitle: "仅对 429/5xx 等 retryable 错误退避重试；4xx 参数错立即返回",
    detail:
      "调用 Memory / Log / Resend / Webhook / SMTP 或自定义 EmailTransport 发送邮件；遇可重试瞬时错误按指数退避 + 抖动重试，全程支持 AbortSignal 中断。",
    apis: ["EmailRetryOptions", "EmailTransport", "EmailTransportError"],
  },
  {
    id: "observe",
    step: "5",
    title: "零 PII 观测与结果返回",
    subtitle: "仅上报耗时、收件人数与状态码，绝不泄露邮箱地址或正文",
    detail:
      "通过 EmailObserver / emailTelemetry() 上报发信指标与日志，返回包含 message id 与 accepted 列表的 EmailSendResult。",
    apis: ["EmailObserver", "emailTelemetry()", "EmailSendResult"],
  },
];

const EMAIL_SCENARIOS_ZH: readonly FlowScenario[] = [
  {
    id: "prod-ok",
    label: "生产模板邮件发送成功",
    summary: "渲染模板 → 安全校验 → 注入 traceparent → 传输器投递成功 → 零 PII 上报指标。",
    path: ["template", "validate", "staging", "retry", "observe"],
    outcome: "success",
    outcomeBadge: "投递成功",
  },
  {
    id: "staging-safe",
    label: "预发环境防误发重定向",
    summary:
      "配置 overrideTo: 'qa-sink@acme.dev' 后，即使业务传了真实客户邮箱也只会发到测试收件箱！",
    path: ["template", "validate", "staging", "retry", "observe"],
    outcome: "info",
    outcomeBadge: "已重定向至 QA",
    notes: {
      staging: "收件人被改写为 qa-sink@acme.dev，原收件人保存在 X-Sunx-Original-To 便于 QA 核对。",
    },
  },
  {
    id: "crlf-blocked",
    label: "CRLF 头注入 / 超大附件拦截",
    summary:
      "恶意主题含 \\r\\nBcc: evil@x.com 在第 2 步直接抛出 EmailValidationError，绝不发往邮件服务商。",
    path: ["template", "validate"],
    outcome: "error",
    outcomeBadge: "校验拦截",
  },
];

const EMAIL_NODES_EN: readonly FlowNode[] = [
  {
    id: "template",
    step: "1",
    title: "Template Render & XSS Escaping (Optional)",
    subtitle: "sendTemplate() renders typed data with escapeHtml() safety",
    detail:
      "Renders typed payloads into { subject, text, html, headers } using pure functions, React Email, or MJML.",
    apis: ["sendTemplate()", "registerTemplate()", "escapeHtml()"],
  },
  {
    id: "validate",
    step: "2",
    title: "Normalization & CRLF Injection Guard",
    subtitle: "Blocks \\r\\n / \\0 header attacks and enforces attachment byte limits",
    detail:
      "Validates addresses, blocks CRLF/NUL injection (EmailValidationError), and checks maxAttachments / maxTotalAttachmentBytes before touching any transport.",
    apis: ["EmailValidationError", "maxAttachments", "maxTotalAttachmentBytes"],
  },
  {
    id: "staging",
    step: "3",
    title: "Staging Guard (overrideTo) & onBeforeSend",
    subtitle: "Redirects all recipients safely in staging & injects traceparent",
    detail:
      "overrideTo rewrites recipients to a QA inbox while recording originals in X-Sunx-Original-* headers; onBeforeSend attaches trace headers safely.",
    apis: ["overrideTo", "onBeforeSend", "emailTraceHook()"],
  },
  {
    id: "retry",
    step: "4",
    title: "Selective Retry & Transport Delivery",
    subtitle: "Retries only retryable 429/5xx transport errors with jitter",
    detail:
      "Delivers via Memory / Log / Resend / Webhook / SMTP or custom EmailTransport, respecting AbortSignal throughout backoff.",
    apis: ["EmailRetryOptions", "EmailTransport", "EmailTransportError"],
  },
  {
    id: "observe",
    step: "5",
    title: "Zero-PII Telemetry & Result",
    subtitle: "Reports latency & recipient counts without leaking addresses or bodies",
    detail:
      "Emits safe metrics via EmailObserver / emailTelemetry() and returns a frozen EmailSendResult.",
    apis: ["EmailObserver", "emailTelemetry()", "EmailSendResult"],
  },
];

const EMAIL_SCENARIOS_EN: readonly FlowScenario[] = [
  {
    id: "prod-ok",
    label: "Production Template Delivery",
    summary:
      "Renders template → validates security → attaches traceparent → delivers & reports metrics.",
    path: ["template", "validate", "staging", "retry", "observe"],
    outcome: "success",
    outcomeBadge: "Delivered",
  },
  {
    id: "staging-safe",
    label: "Staging overrideTo Redirect",
    summary:
      "All customer emails redirect cleanly to qa-sink@acme.dev with original headers preserved.",
    path: ["template", "validate", "staging", "retry", "observe"],
    outcome: "info",
    outcomeBadge: "Redirected to QA",
  },
  {
    id: "crlf-blocked",
    label: "CRLF / Attachment Guard Blocked",
    summary:
      "Malicious \\r\\n header injection fails immediately at Step 2 with EmailValidationError.",
    path: ["template", "validate"],
    outcome: "error",
    outcomeBadge: "Validation Blocked",
  },
];

export function EmailPipelineFlow({ lang = "zh" }: { lang?: "zh" | "en" }) {
  return (
    <InteractiveFlow
      lang={lang}
      title={
        lang === "zh"
          ? "邮件安全校验、预发拦截与投递管线（可交互）"
          : "Email Security, Staging Guard & Delivery Pipeline (Interactive)"
      }
      subtitle={
        lang === "zh"
          ? "点击切换生产发送、预发防误发重定向与头注入拦截场景，一目了然掌握 Mailer 防线"
          : "Switch between production delivery, staging overrideTo safety, and CRLF header-injection blocking"
      }
      nodes={lang === "zh" ? EMAIL_NODES_ZH : EMAIL_NODES_EN}
      scenarios={lang === "zh" ? EMAIL_SCENARIOS_ZH : EMAIL_SCENARIOS_EN}
    />
  );
}

// ============================================================================
// 16. Dual-Mode RPC Flow (TypeScript RPC + Connect / gRPC-Web on @sunxjs/http)
// ============================================================================

const RPC_NODES_ZH: readonly FlowNode[] = [
  {
    id: "http-edge",
    step: "1",
    title: "共享 @sunxjs/http 同端口入口与全局中间件",
    subtitle: "与 REST / WebSocket 共用 Bun.serve：Tracing、日志、CORS、限流一次生效",
    detail:
      "RpcMiddleware 与 ConnectMiddleware 直接挂载在 @sunxjs/http 中间件链上。RPC 请求天然享受 httpTelemetry()、httpLogging()、cors()、httpResilience() 与 app.inject() 零端口测试。",
    apis: ["RpcMiddleware", "ConnectMiddleware", "HttpModule.forRoot()"],
  },
  {
    id: "protocol-gate",
    step: "2",
    title: "协议分流与原生 gRPC 415 门控",
    subtitle: "识别 /rpc/*、Connect、gRPC-Web；显式 415 拒绝原生 application/grpc",
    detail:
      "路径匹配 /rpc/<proc> 进入零依赖 TypeScript RPC；匹配 /<Service>/<Method> 进入 Connect / gRPC-Web 协议引擎；遇到依赖 HTTP/2 trailers 的原生 application/grpc 立即返回 415 与清晰指引。",
    apis: [
      "isNativeGrpcContentType()",
      "detectConnectProtocol()",
      "RpcUnsupportedProtocolError (415)",
    ],
  },
  {
    id: "decode-validate",
    step: "3",
    title: "有界读取、解码与 Schema 校验",
    subtitle: "maxBodyBytes 防 OOM + JsonRpcCodec / Protobuf 解码 + Standard Schema 校验",
    detail:
      "流式计字节防止超大请求打爆内存（413 RpcPayloadTooLargeError）；TypeScript RPC 使用 Standard Schema v1（Zod/Valibot/ArkType）校验入参（400 RpcValidationError）；Connect 支持 JSON 与 Protobuf 二进制帧。",
    apis: ["maxBodyBytes", "RpcCodec", "defineProcedure.input()"],
  },
  {
    id: "interceptors-di",
    step: "4",
    title: "洋葱拦截器 & 请求级 DI 作用域",
    subtitle: "全局 + 过程级 RpcInterceptor 鉴权，ctx.scope 按需解析 scoped 服务",
    detail:
      "依次执行全局与过程级拦截器（鉴权、多租户上下文、响应头附加），并在模块可见性边界内创建请求级 ScopeContext；流式推送在流关闭后才释放作用域。",
    apis: ["RpcInterceptor", "createRpcStateKey()", "ctx.scope"],
  },
  {
    id: "response-stream",
    step: "5",
    title: "结构化响应 / 流式推送 & 指标上报",
    subtitle: "Unary 返回 JSON/Proto；Streaming 输出 SSE / Connect 帧 / gRPC-Web Trailer",
    detail:
      "Unary 返回结果或标准跨协议错误码（RPC_CODES）；Streaming 输出标准 SSE 或 5 字节信封帧；旁路通知 rpcTelemetry() 与 EventBus，停机时自动排空。",
    apis: ["createRpcClient<AppRouter>()", "rpcTelemetry()", "RPC_CODES"],
  },
];

const RPC_SCENARIOS_ZH: readonly FlowScenario[] = [
  {
    id: "ts-unary",
    label: "TypeScript 端到端 RPC（Unary）",
    summary:
      "前端或微服务通过 createRpcClient<AppRouter>() 调用 query/mutation，零 .proto 获得 100% 类型推导！",
    path: ["http-edge", "protocol-gate", "decode-validate", "interceptors-di", "response-stream"],
    outcome: "success",
    outcomeBadge: "200 类型安全",
  },
  {
    id: "ts-stream",
    label: "TypeScript 服务端流式推送（SSE）",
    summary:
      "client.users.watch.stream() 经标准 text/event-stream 逐条接收强类型 chunk，断连自动中止 signal 并释放作用域。",
    path: ["http-edge", "protocol-gate", "decode-validate", "interceptors-di", "response-stream"],
    outcome: "info",
    outcomeBadge: "SSE Streaming",
    notes: {
      "interceptors-di":
        "前置鉴权若失败直接返回真实 HTTP 401，不会错误返回 200 text/event-stream。",
    },
  },
  {
    id: "connect-grpcweb",
    label: "Connect / gRPC-Web（Protobuf 跨语言）",
    summary:
      "Go/Java/浏览器客户端按 /acme.user.v1.UserService/GetUser 调用，原生支持 Protobuf 帧与 gRPC-Web Trailer。",
    path: ["http-edge", "protocol-gate", "decode-validate", "interceptors-di", "response-stream"],
    outcome: "success",
    outcomeBadge: "Connect / gRPC-Web",
  },
  {
    id: "native-grpc-415",
    label: "原生 application/grpc（415 诚实拒绝）",
    summary:
      "Bun.serve 不支持原生 HTTP/2 trailers，收到 application/grpc 立即返回 415 并引导切换 Connect 或 gRPC-Web。",
    path: ["http-edge", "protocol-gate"],
    outcome: "warn",
    outcomeBadge: "415 诚实拒绝",
    notes: {
      "protocol-gate":
        "与 dunx 保持一致的诚实能力边界：返回 HTTP 415 + JSON 诊断说明，绝不静默挂死。",
    },
  },
];

const RPC_NODES_EN: readonly FlowNode[] = [
  {
    id: "http-edge",
    step: "1",
    title: "Shared @sunxjs/http Edge & Global Middleware",
    subtitle: "Same Bun.serve port as REST & WebSocket: tracing, logs, CORS, rate limits",
    detail:
      "RpcMiddleware and ConnectMiddleware plug directly into @sunxjs/http's middleware chain, sharing httpTelemetry(), httpLogging(), cors(), httpResilience(), and zero-port app.inject().",
    apis: ["RpcMiddleware", "ConnectMiddleware", "HttpModule.forRoot()"],
  },
  {
    id: "protocol-gate",
    step: "2",
    title: "Protocol Router & Native gRPC 415 Guard",
    subtitle: "Routes /rpc/*, Connect, and gRPC-Web; rejects native application/grpc with 415",
    detail:
      "Matches /rpc/<proc> to zero-dep TypeScript RPC and /<Service>/<Method> to Connect/gRPC-Web, immediately returning 415 for native HTTP/2-trailer application/grpc.",
    apis: [
      "isNativeGrpcContentType()",
      "detectConnectProtocol()",
      "RpcUnsupportedProtocolError (415)",
    ],
  },
  {
    id: "decode-validate",
    step: "3",
    title: "Bounded Read, Decode & Schema Validation",
    subtitle: "maxBodyBytes OOM guard + Codec/Protobuf decode + Standard Schema",
    detail:
      "Streams request bodies with a hard byte limit (413 RpcPayloadTooLargeError), validates TypeScript RPC inputs via Standard Schema v1 (400 RpcValidationError), and decodes Connect/gRPC-Web JSON or Protobuf frames.",
    apis: ["maxBodyBytes", "RpcCodec", "defineProcedure.input()"],
  },
  {
    id: "interceptors-di",
    step: "4",
    title: "Onion Interceptors & Per-Request DI Scope",
    subtitle: "Global + procedure RpcInterceptors with lazy ctx.scope disposal",
    detail:
      "Runs onion interceptors for auth/tenancy/headers and allocates a module-scoped ScopeContext that stays alive for the full duration of streaming calls.",
    apis: ["RpcInterceptor", "createRpcStateKey()", "ctx.scope"],
  },
  {
    id: "response-stream",
    step: "5",
    title: "Typed Response / Streaming & Telemetry",
    subtitle: "JSON/Proto unary or SSE / Connect / gRPC-Web streaming + rpcTelemetry()",
    detail:
      "Returns canonical RPC_CODES errors, SSE or 5-byte framed streams, emits low-cardinality rpcTelemetry() metrics, and drains active streams cleanly on shutdown.",
    apis: ["createRpcClient<AppRouter>()", "rpcTelemetry()", "RPC_CODES"],
  },
];

const RPC_SCENARIOS_EN: readonly FlowScenario[] = [
  {
    id: "ts-unary",
    label: "TypeScript End-to-End RPC (Unary)",
    summary:
      "createRpcClient<AppRouter>() gives 100% inferred inputs & outputs with zero .proto codegen.",
    path: ["http-edge", "protocol-gate", "decode-validate", "interceptors-di", "response-stream"],
    outcome: "success",
    outcomeBadge: "200 Type-Safe",
  },
  {
    id: "ts-stream",
    label: "TypeScript Server Streaming (SSE)",
    summary:
      "client.users.watch.stream() streams typed chunks over standard SSE with abort & scope cleanup.",
    path: ["http-edge", "protocol-gate", "decode-validate", "interceptors-di", "response-stream"],
    outcome: "info",
    outcomeBadge: "SSE Streaming",
  },
  {
    id: "connect-grpcweb",
    label: "Connect / gRPC-Web (Protobuf)",
    summary:
      "Polyglot clients call /acme.user.v1.UserService/GetUser via Connect JSON/Proto or gRPC-Web frames.",
    path: ["http-edge", "protocol-gate", "decode-validate", "interceptors-di", "response-stream"],
    outcome: "success",
    outcomeBadge: "Connect / gRPC-Web",
  },
  {
    id: "native-grpc-415",
    label: "Native application/grpc (415 Guard)",
    summary:
      "Bun.serve lacks HTTP/2 trailers — immediately returns 415 guiding callers to Connect or gRPC-Web.",
    path: ["http-edge", "protocol-gate"],
    outcome: "warn",
    outcomeBadge: "415 Guarded",
  },
];

export function RpcDualModeFlow({ lang = "zh" }: { lang?: "zh" | "en" }) {
  return (
    <InteractiveFlow
      lang={lang}
      title={
        lang === "zh"
          ? "双模式 RPC 协议分流与执行链路（可交互）"
          : "Dual-Mode RPC Protocol Routing & Pipeline (Interactive)"
      }
      subtitle={
        lang === "zh"
          ? "点击切换 TypeScript RPC、SSE 流式推送、Connect/gRPC-Web 与原生 gRPC 415 门控，直观理解同端口双模式架构"
          : "Switch between TypeScript RPC, SSE streaming, Connect/gRPC-Web, and the 415 native gRPC guard"
      }
      nodes={lang === "zh" ? RPC_NODES_ZH : RPC_NODES_EN}
      scenarios={lang === "zh" ? RPC_SCENARIOS_ZH : RPC_SCENARIOS_EN}
    />
  );
}
