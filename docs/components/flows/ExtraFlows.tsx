import { InteractiveFlow, type FlowNode, type FlowScenario } from "../InteractiveFlow";

// ============================================================================
// 5. HTTP Kubernetes Graceful Shutdown & Drain Flow
// ============================================================================

const HTTP_SHUTDOWN_NODES_ZH: readonly FlowNode[] = [
  {
    id: "enter-drain",
    step: "1",
    title: "进入 draining 排空态",
    subtitle: "收到 SIGTERM/SIGINT 或调用 app.drain() / app.close()",
    detail:
      "HttpServer 立即将状态从 listening 切换为 draining。此后所有新业务流量立即收到 503 Service Unavailable（附 Connection: close 与 Retry-After: 1），防止客户端继续把新请求打到即将下线的 Pod。",
    apis: ["app.drain()", "app.close()", "app.enableShutdownHooks()"],
  },
  {
    id: "exempt-probes",
    step: "2",
    title: "探针与白名单豁免判定",
    subtitle: "自动放行 /livez，/readyz 返回 503 通知摘流",
    branchLabel: "排空期并行生效",
    detail:
      "内置 healthCheck() 的 livenessPath（默认 GET/HEAD /livez）在排空期自动豁免，防止 kubelet 误杀仍在收尾的 Pod；readinessPath（/readyz）返回 503 告知 Service 立即摘除流量；亦可通过 shutdown.allowDuringDrain(req) 豁免 /metrics 等管理路径。",
    apis: ["healthCheck()", "shutdown.allowDuringDrain"],
  },
  {
    id: "drain-delay",
    step: "3",
    title: "等待 drainDelay 摘流窗口",
    subtitle: "等待 kube-proxy / Ingress Controller 更新 Endpoints",
    detail:
      "按 shutdown.drainDelay（默认 0ms，Kubernetes 生产建议 2000–5000ms）等待集群控制面完成摘流同步，彻底消除滚动发布瞬间的 502/Connection Reset。",
    apis: ["shutdown.drainDelay"],
  },
  {
    id: "stop-intake",
    step: "4",
    title: "停接新连接 & 等待在途 HTTP 请求",
    subtitle: "调用 Bun server.stop(false)，等待已进入的普通请求自然返回",
    detail: "不再接受新的 TCP 连接，同时耐心等待已经进入业务处理器的 HTTP 请求完成响应与出站收尾。",
    apis: ["server.stop(false)"],
  },
  {
    id: "close-long-lived",
    step: "5",
    title: "优雅终止长连接（SSE & WebSocket）",
    subtitle: "中止活跃 SSE 流；向 WebSocket 发送 1001 关闭帧",
    detail:
      "自动中止并关闭全部活跃 SSE 流并释放其延迟作用域；向所有 WebSocket 连接发送标准 1001 Going Away 关闭码，并等待异步 @OnClose 处理器与请求作用域释放完成。",
    apis: ["SseStream", "@OnClose", "ScopeContext.dispose()"],
  },
  {
    id: "finalize",
    step: "6",
    title: "收尾落定 / 超时强杀 & onAfterClose",
    subtitle: "受 shutdown.timeout（默认 10s）保护，最后刷盘日志与关闭共享客户端",
    detail:
      "按时收敛后进入 stopped 状态并清空 url/port；若超过 shutdown.timeout 仍未收敛，则抛出 HttpShutdownTimeoutError（SXH5003）、中止全部残留 signal 并强制清理。最后由 Core 释放全部作用域与 Provider，并执行一次 onAfterClose。",
    apis: ["shutdown.timeout", "HttpShutdownTimeoutError", "onAfterClose"],
  },
];

const HTTP_SHUTDOWN_SCENARIOS_ZH: readonly FlowScenario[] = [
  {
    id: "clean",
    label: "正常滚动发布停机",
    summary: "K8s 发送 SIGTERM → 排空摘流 → 在途请求与长连接全部按时收尾 → 零丢请求优雅退出。",
    path: [
      "enter-drain",
      "exempt-probes",
      "drain-delay",
      "stop-intake",
      "close-long-lived",
      "finalize",
    ],
    outcome: "success",
    outcomeBadge: "零丢请求 stopped",
  },
  {
    id: "probe-vs-traffic",
    label: "排空期流量与探针分流",
    summary:
      "同一时间打来的新业务请求被立即 503 拒掉，/readyz 返回 503 触发摘流，而 /livez 依然 200 保活。",
    path: ["enter-drain", "exempt-probes"],
    outcome: "info",
    outcomeBadge: "新流量 503 / livez 200",
    notes: {
      "exempt-probes":
        "新业务流量与 /readyz 立即返回 503；/livez 与 allowDuringDrain 白名单请求照常返回 200。",
    },
  },
  {
    id: "timeout",
    label: "慢请求超时强杀兜底",
    summary: "某个在途请求或长连接卡死超过 shutdown.timeout，框架触发超时兜底防止 Pod 拖死。",
    path: ["enter-drain", "drain-delay", "stop-intake", "finalize"],
    outcome: "error",
    outcomeBadge: "SXH5003 强制收尾",
    notes: {
      finalize:
        "超过 shutdown.timeout 抛出 HttpShutdownTimeoutError，中止所有残留 ctx.signal，强制关闭连接并仍执行 Core 收尾。",
    },
  },
];

const HTTP_SHUTDOWN_NODES_EN: readonly FlowNode[] = [
  {
    id: "enter-drain",
    step: "1",
    title: "Enter Draining State",
    subtitle: "Triggered by SIGTERM/SIGINT, app.drain(), or app.close()",
    detail:
      "HttpServer switches from listening to draining. New traffic immediately receives 503 Service Unavailable (with Connection: close and Retry-After: 1).",
    apis: ["app.drain()", "app.close()", "app.enableShutdownHooks()"],
  },
  {
    id: "exempt-probes",
    step: "2",
    title: "Probe & Allowlist Check",
    subtitle: "/livez stays 200; /readyz returns 503 to trigger LB removal",
    branchLabel: "Active During Drain",
    detail:
      "Built-in healthCheck() livenessPath (/livez) is automatically exempt so kubelet won't kill a draining pod. readinessPath (/readyz) fails with 503 so Kubernetes removes the pod from Endpoints.",
    apis: ["healthCheck()", "shutdown.allowDuringDrain"],
  },
  {
    id: "drain-delay",
    step: "3",
    title: "Wait shutdown.drainDelay",
    subtitle: "Allows kube-proxy / Ingress Controllers to propagate removal",
    detail:
      "Waits shutdown.drainDelay (default 0ms; 2000–5000ms recommended in Kubernetes) so load balancers stop routing traffic before sockets close.",
    apis: ["shutdown.drainDelay"],
  },
  {
    id: "stop-intake",
    step: "4",
    title: "Stop Accepting & Wait In-Flight HTTP",
    subtitle: "Calls Bun server.stop(false) and lets active requests finish",
    detail:
      "Stops accepting new TCP connections while allowing already-admitted HTTP requests to complete normally.",
    apis: ["server.stop(false)"],
  },
  {
    id: "close-long-lived",
    step: "5",
    title: "Gracefully Close SSE & WebSocket",
    subtitle: "Aborts active SSE streams; closes WebSockets with code 1001",
    detail:
      "Closes active SSE streams (disposing deferred scopes) and sends WebSocket close code 1001 Going Away, awaiting async @OnClose handlers and scope disposal.",
    apis: ["SseStream", "@OnClose", "ScopeContext.dispose()"],
  },
  {
    id: "finalize",
    step: "6",
    title: "Finalize / Timeout Guard & onAfterClose",
    subtitle: "Bounded by shutdown.timeout (default 10s), then runs Core cleanup",
    detail:
      "Transitions cleanly to stopped if settled in time. On expiry, throws HttpShutdownTimeoutError (SXH5003), aborts remaining signals, forces closure, and still runs Core disposal + onAfterClose.",
    apis: ["shutdown.timeout", "HttpShutdownTimeoutError", "onAfterClose"],
  },
];

const HTTP_SHUTDOWN_SCENARIOS_EN: readonly FlowScenario[] = [
  {
    id: "clean",
    label: "Clean Rolling Deployment",
    summary:
      "SIGTERM → LB drain delay → in-flight requests and long-lived connections settle cleanly → zero dropped traffic.",
    path: [
      "enter-drain",
      "exempt-probes",
      "drain-delay",
      "stop-intake",
      "close-long-lived",
      "finalize",
    ],
    outcome: "success",
    outcomeBadge: "Zero Drops (stopped)",
  },
  {
    id: "probe-vs-traffic",
    label: "Drain Traffic vs Probes",
    summary:
      "New business requests and /readyz get 503 immediately while /livez keeps returning 200.",
    path: ["enter-drain", "exempt-probes"],
    outcome: "info",
    outcomeBadge: "Traffic 503 / livez 200",
    notes: {
      "exempt-probes":
        "Business requests & /readyz return 503; /livez and shutdown.allowDuringDrain() requests continue passing.",
    },
  },
  {
    id: "timeout",
    label: "Stuck Request Timeout Guard",
    summary:
      "A hung request exceeds shutdown.timeout — Sunx aborts remaining signals and forces cleanup.",
    path: ["enter-drain", "drain-delay", "stop-intake", "finalize"],
    outcome: "error",
    outcomeBadge: "SXH5003 Forced Close",
    notes: {
      finalize:
        "Throws HttpShutdownTimeoutError, aborts remaining ctx.signal handles, force-stops Bun.serve, and runs Core teardown.",
    },
  },
];

export function HttpShutdownFlow({ lang = "zh" }: { lang?: "zh" | "en" }) {
  return (
    <InteractiveFlow
      lang={lang}
      title={
        lang === "zh"
          ? "K8s 优雅停机与排空流程（可交互）"
          : "Kubernetes Graceful Shutdown & Drain Flow (Interactive)"
      }
      subtitle={
        lang === "zh"
          ? "点击切换不同场景，查看滚动发布时探针分流、长连接收敛与超时强制兜底的执行顺序"
          : "Switch scenarios to see probe handling, long-lived stream shutdown, and timeout enforcement"
      }
      nodes={lang === "zh" ? HTTP_SHUTDOWN_NODES_ZH : HTTP_SHUTDOWN_NODES_EN}
      scenarios={lang === "zh" ? HTTP_SHUTDOWN_SCENARIOS_ZH : HTTP_SHUTDOWN_SCENARIOS_EN}
    />
  );
}

// ============================================================================
// 6. Multi-Tier Cache (L1 + L2 + Singleflight + Epoch + Broadcast) Flow
// ============================================================================

const CACHE_NODES_ZH: readonly FlowNode[] = [
  {
    id: "l1-read",
    step: "1",
    title: "L1 本地内存读（MemoryStore）",
    subtitle: "进程内 O(1) LRU + 单调时钟 TTL 检查",
    detail:
      "读取优先查询本进程内存 L1。命中时直接反序列化返回，零网络 RTT；未命中则进入并发合并与 L2 远端路径。",
    apis: ["cache.get()", "cache.getOrSet()", "MemoryStore"],
  },
  {
    id: "singleflight",
    step: "2",
    title: "Singleflight 并发合并与防死锁",
    subtitle: "同实例同 Key 并发请求只发起一次回源",
    detail:
      "高并发缓存击穿时，同一节点内对同一 Key 的并发 getOrSet() 会自动合并为单次 L2 查询或 factory() 调用，共享同一个 Promise，并内置重入死锁检测防止嵌套自调用卡死。",
    apis: ["cache.getOrSet()", "Singleflight"],
  },
  {
    id: "l2-read",
    step: "3",
    title: "L2 远端权威缓存读（Redis / 共享 Store）",
    subtitle: "同时获取值与剩余 TTL（getWithTtl / get + getTtl）",
    detail:
      "L2 是跨实例共享的权威副本。若 L2 命中，同时拿到剩余 TTL，确保回填到 L1 的过期时间绝不会超过 L2 的真实剩余寿命。",
    apis: ["RedisCacheStore", "getWithTtl()"],
  },
  {
    id: "factory",
    step: "4",
    title: "执行业务 factory() 回源查库",
    subtitle: "仅在 L1 与 L2 均未命中时触发，支持跳过 undefined / 空值",
    detail:
      "从数据库或下游接口计算最新结果，写入 L2 并校验代际令牌；若在回源期间该 Key 已被并发修改或删除，结果仍会返回给本次调用方，但绝不回填覆盖新数据！",
    apis: ["cache.getOrSet(key, factory, opts)"],
  },
  {
    id: "epoch-backfill",
    step: "5",
    title: "代际令牌校验 & L1 串行写队列回填",
    subtitle: "对比 Key / Namespace 代际，彻底杜绝陈旧数据脏写 L1",
    detail:
      "回填 L1 前再次核对捕获的 KeyToken（物理 Key 版本 + Namespace 版本）：只要期间没有发生 set/del/clear 或收到远端失效广播，才通过 L1 串行写队列按有界 TTL 安全写入本地内存。",
    apis: ["Epoch Token", "L1 Serial Write Queue"],
  },
  {
    id: "write-broadcast",
    step: "6",
    title: "写/删路径：清 L1 → 写/删 L2 → 广播失效",
    subtitle: "不主动回填本节点 L1，由 CacheNotifier 通知其他实例清 L1",
    branchLabel: "写 / 删路径",
    detail:
      "执行 set/mset/del/delByPattern/clear 时：先递增代际并摘除进行中的 Singleflight → 清理本节点 L1 → 写入或删除权威 L2 → 通过 CacheNotifier 广播失效消息；其他实例收到后跳过自身 origin 并清理各自 L1。",
    apis: ["cache.set()", "cache.del()", "cache.delByPattern()", "CacheNotifier"],
  },
];

const CACHE_SCENARIOS_ZH: readonly FlowScenario[] = [
  {
    id: "l1-hit",
    label: "L1 本地极速命中",
    summary: "热数据在本进程内存直接命中，零网络往返、亚微秒级返回。",
    path: ["l1-read"],
    outcome: "success",
    outcomeBadge: "L1 Hit（0 RTT）",
  },
  {
    id: "l2-hit",
    label: "L2 命中 + 安全回填 L1",
    summary:
      "L1 未命中但权威 L2 命中：经 Singleflight 与代际校验后，按有界 TTL 安全回填至本地 L1。",
    path: ["l1-read", "singleflight", "l2-read", "epoch-backfill"],
    outcome: "info",
    outcomeBadge: "L2 Hit → 回填 L1",
    notes: {
      "epoch-backfill":
        "核对 KeyToken 依然新鲜，通过 L1 串行写队列写入本地副本；后续请求直接 L1 命中。",
    },
  },
  {
    id: "miss-factory",
    label: "双层未命中 + Singleflight 回源",
    summary: "100 个并发请求同时未命中，仅放行 1 次 factory() 查库，写 L2 并在代际新鲜时回填 L1。",
    path: ["l1-read", "singleflight", "l2-read", "factory", "epoch-backfill"],
    outcome: "warn",
    outcomeBadge: "单次回源防击穿",
    notes: {
      singleflight: "其余 99 个并发调用复用了同一条 Promise，数据库压力直接下降 99%。",
    },
  },
  {
    id: "write-invalidate",
    label: "写入 / 删除 + 跨节点广播",
    summary: "遵循「递增代际 → 清本节点 L1 → 写/删 L2 → 广播其他实例清 L1」，杜绝双写错序脏读。",
    path: ["write-broadcast"],
    outcome: "info",
    outcomeBadge: "集群最终一致",
    notes: {
      "write-broadcast":
        "写路径刻意不直接回填本节点 L1，避免并发写导致本地 L1 与权威 L2 最终胜出值相反。",
    },
  },
];

const CACHE_NODES_EN: readonly FlowNode[] = [
  {
    id: "l1-read",
    step: "1",
    title: "L1 Local Memory Read (MemoryStore)",
    subtitle: "In-process O(1) LRU + monotonic TTL check",
    detail:
      "Reads always check in-process L1 first. On a hit, deserializes and returns immediately with zero network RTT.",
    apis: ["cache.get()", "cache.getOrSet()", "MemoryStore"],
  },
  {
    id: "singleflight",
    step: "2",
    title: "Singleflight Coalescing & Deadlock Guard",
    subtitle: "Collapses concurrent misses for the same key into one load",
    detail:
      "Prevents cache stampedes by coalescing concurrent in-process getOrSet() calls for the same key into a single L2/factory execution, with built-in re-entrancy deadlock detection.",
    apis: ["cache.getOrSet()", "Singleflight"],
  },
  {
    id: "l2-read",
    step: "3",
    title: "L2 Authoritative Remote Read",
    subtitle: "Fetches value + remaining TTL (getWithTtl / get + getTtl)",
    detail:
      "L2 is the shared authoritative source across replicas. Reading remaining TTL ensures L1 backfill never outlives L2.",
    apis: ["RedisCacheStore", "getWithTtl()"],
  },
  {
    id: "factory",
    step: "4",
    title: "Invoke Business factory() Loader",
    subtitle: "Runs only when both L1 and L2 miss",
    detail:
      "Computes fresh data from DB/upstream and writes to L2. If the key was mutated or invalidated mid-flight, the caller still receives the value, but stale data is never written back to cache.",
    apis: ["cache.getOrSet(key, factory, opts)"],
  },
  {
    id: "epoch-backfill",
    step: "5",
    title: "Epoch Verification & L1 Serial Backfill",
    subtitle: "Verifies key/namespace generation tokens before populating L1",
    detail:
      "Checks the captured KeyToken (physical key + namespace epochs) before entering the L1 serial write queue so stale L2 reads or slow factory calls can never overwrite newer writes.",
    apis: ["Epoch Token", "L1 Serial Write Queue"],
  },
  {
    id: "write-broadcast",
    step: "6",
    title: "Write / Delete: Clear L1 → Mutate L2 → Broadcast",
    subtitle: "Never backfills local L1 on write; broadcasts invalidation to peers",
    branchLabel: "Write / Delete Path",
    detail:
      "Increments epochs & detaches in-flight Singleflight → deletes local L1 → writes/deletes L2 → broadcasts invalidation via CacheNotifier so sibling replicas evict their L1 copies.",
    apis: ["cache.set()", "cache.del()", "cache.delByPattern()", "CacheNotifier"],
  },
];

const CACHE_SCENARIOS_EN: readonly FlowScenario[] = [
  {
    id: "l1-hit",
    label: "L1 Local Hit",
    summary: "Hot key served directly from in-process memory with zero network RTT.",
    path: ["l1-read"],
    outcome: "success",
    outcomeBadge: "L1 Hit (0 RTT)",
  },
  {
    id: "l2-hit",
    label: "L2 Hit + Safe L1 Backfill",
    summary:
      "L1 misses, L2 hits; epoch token verifies freshness and safely backfills L1 with bounded TTL.",
    path: ["l1-read", "singleflight", "l2-read", "epoch-backfill"],
    outcome: "info",
    outcomeBadge: "L2 Hit → L1 Backfill",
  },
  {
    id: "miss-factory",
    label: "Double Miss + Singleflight",
    summary:
      "100 concurrent misses collapse into 1 factory() DB call, updating L2 and safely backfilling L1.",
    path: ["l1-read", "singleflight", "l2-read", "factory", "epoch-backfill"],
    outcome: "warn",
    outcomeBadge: "Stampede Protected",
  },
  {
    id: "write-invalidate",
    label: "Write / Delete + Broadcast",
    summary: "Bump epoch → clear local L1 → update L2 → broadcast invalidation to sibling nodes.",
    path: ["write-broadcast"],
    outcome: "info",
    outcomeBadge: "Cluster Consistent",
  },
];

export function CacheMultiTierFlow({ lang = "zh" }: { lang?: "zh" | "en" }) {
  return (
    <InteractiveFlow
      lang={lang}
      title={
        lang === "zh"
          ? "多级缓存读写与一致性流转（可交互）"
          : "Multi-Tier Cache Read/Write Consistency Flow (Interactive)"
      }
      subtitle={
        lang === "zh"
          ? "点击切换 L1 命中、L2 回填、Singleflight 回源与写入广播场景，直观理解如何杜绝脏读与击穿"
          : "Switch between L1 hit, L2 backfill, Singleflight miss, and write broadcast to inspect consistency guarantees"
      }
      nodes={lang === "zh" ? CACHE_NODES_ZH : CACHE_NODES_EN}
      scenarios={lang === "zh" ? CACHE_SCENARIOS_ZH : CACHE_SCENARIOS_EN}
    />
  );
}

// ============================================================================
// 7. Resilience Outbound Policy Pipeline Flow
// ============================================================================

const RESILIENCE_NODES_ZH: readonly FlowNode[] = [
  {
    id: "fallback",
    step: "1",
    title: "fallback（最外层业务兜底）",
    subtitle: "当重试耗尽、熔断打开或超时后提供降级结果",
    detail:
      "位于最外层捕获所有未恢复的失败，按业务策略返回缓存快照、默认降级值或排队占位状态（例如 queued_for_retry），避免把下游故障直接暴露成 500。",
    apis: ["fallback({ handler, shouldFallback })"],
  },
  {
    id: "retry",
    step: "2",
    title: "retry（退避重试 + 重试预算）",
    subtitle: "包裹在熔断器外层，每次重试单独经过熔断与单次超时",
    detail:
      "对瞬时网络抖动或 502/503/超时执行指数退避 + Full Jitter 重试；配合 RetryBudget 防止重试风暴。默认不重试 CircuitOpenError，避免反复撞击已熔断的下游。",
    apis: ["retry({ maxAttempts, jitter })", "new RetryBudget()"],
  },
  {
    id: "breaker",
    step: "3",
    title: "circuitBreaker（熔断器）",
    subtitle: "Closed → Open 快速失败 → Half-Open 探针恢复",
    detail:
      "统计滚动窗口内的失败率；一旦下游雪崩达到阈值即切换为 Open 状态，毫秒级直接抛出 CircuitOpenError，不再把请求发往垂死服务；冷却期后进入 Half-Open 放行少量探针验证恢复。",
    apis: ["circuitBreaker()", "CircuitOpenError"],
  },
  {
    id: "bulkhead",
    step: "4",
    title: "bulkhead（舱壁并发隔离）",
    subtitle: "限制单一下游的最大并发数与排队上限",
    detail:
      "防止某一个慢接口把整个服务的连接池和协程配额全部占满。超出 maxConcurrent 进入有限队列，超出 maxQueue 或排队超时立刻抛出 BulkheadRejectedError。",
    apis: ["bulkhead({ maxConcurrent, maxQueue })", "BulkheadRejectedError"],
  },
  {
    id: "ratelimit",
    step: "5",
    title: "rateLimiter（出站限速）",
    subtitle: "控制对合作方/第三方 API 的出站 QPS 配额",
    detail:
      "主动保护有严格配额限制的第三方 API（如短信、支付、AI 模型），防止触发对方封禁或高额超额计费。",
    apis: ["rateLimiter()", "RedisRateLimitStore"],
  },
  {
    id: "timeout",
    step: "6",
    title: "timeout（最内层单次尝试超时）",
    subtitle: "为每一次独立出站尝试设置严格截止时间与 AbortSignal",
    detail:
      "位于最内层，把自动合并后的 AbortSignal 传给底层 fetch / RPC / DB。超时立即中止本次尝试并向上抛出 ResilienceTimeoutError，让外层 retry 决定是否再试一次。",
    apis: ["timeout({ timeoutMs })", "ResilienceTimeoutError", "ctx.signal"],
  },
];

const RESILIENCE_SCENARIOS_ZH: readonly FlowScenario[] = [
  {
    id: "ok",
    label: "正常成功调用",
    summary: "请求依次穿过 6 层保护并成功拿到下游响应，熔断器记录成功样本、舱壁立即归还槽位。",
    path: ["fallback", "retry", "breaker", "bulkhead", "ratelimit", "timeout"],
    outcome: "success",
    outcomeBadge: "成功返回",
  },
  {
    id: "retry-recover",
    label: "单次超时 → 重试成功",
    summary: "第 1 次尝试在最内层 timeout 中止并抛错；外层 retry 退避后发起第 2 次尝试并成功！",
    path: ["fallback", "retry", "breaker", "bulkhead", "ratelimit", "timeout"],
    outcome: "info",
    outcomeBadge: "第 2 次重试成功",
    notes: {
      timeout:
        "第 1 次尝试超过 3000ms 中止 fetch 并抛出 ResilienceTimeoutError；第 2 次尝试在 180ms 内成功返回。",
      retry:
        "捕获超时错误，等待 Full Jitter 退避后递增 attempt=2 重新向下执行，外层 fallback 无需介入。",
    },
  },
  {
    id: "breaker-fallback",
    label: "熔断打开 + Fallback 兜底",
    summary:
      "下游持续故障触发熔断 Open：请求在第 3 层直接短路失败，跳过重试并由最外层 fallback 优雅降级。",
    path: ["fallback", "retry", "breaker"],
    outcome: "warn",
    outcomeBadge: "快速降级兜底",
    notes: {
      breaker: "处于 Open 态，零网络调用立即抛出 CircuitOpenError，保护下游恢复。",
      retry: "检测到 CircuitOpenError，默认不再做无意义重试，直接向上冒泡给 fallback。",
      fallback: "捕获 CircuitOpenError，返回 { status: 'queued_for_retry' } 保住核心下单体验。",
    },
  },
  {
    id: "bulkhead-full",
    label: "舱壁并发打满拦截",
    summary: "下游响应变慢导致并发与等待队列均已打满：第 4 层立即拒绝，防止拖垮整个进程。",
    path: ["fallback", "retry", "breaker", "bulkhead"],
    outcome: "error",
    outcomeBadge: "BulkheadRejected",
    notes: {
      bulkhead:
        "活跃并发达到 maxConcurrent 且等待队列已满，立即抛出 BulkheadRejectedError 隔离慢依赖。",
    },
  },
];

const RESILIENCE_NODES_EN: readonly FlowNode[] = [
  {
    id: "fallback",
    step: "1",
    title: "fallback (Outermost Safety Net)",
    subtitle: "Returns a graceful degraded value after retries/breakers exhaust",
    detail:
      "Wraps the whole pipeline and converts unrecovered failures into safe business fallbacks (cached snapshot, default value, or queued status).",
    apis: ["fallback({ handler, shouldFallback })"],
  },
  {
    id: "retry",
    step: "2",
    title: "retry (Backoff + RetryBudget)",
    subtitle: "Wraps the circuit breaker so each attempt is independently guarded",
    detail:
      "Retries transient failures using exponential backoff + full jitter and optional RetryBudget. Skips CircuitOpenError by default so open circuits are not hammered.",
    apis: ["retry({ maxAttempts, jitter })", "new RetryBudget()"],
  },
  {
    id: "breaker",
    step: "3",
    title: "circuitBreaker",
    subtitle: "Closed → Open fast-fail → Half-Open recovery probe",
    detail:
      "Tracks rolling failure ratios and trips Open when a dependency degrades, failing fast in microseconds with CircuitOpenError until cooldown expires.",
    apis: ["circuitBreaker()", "CircuitOpenError"],
  },
  {
    id: "bulkhead",
    step: "4",
    title: "bulkhead (Concurrency Isolation)",
    subtitle: "Caps max concurrent calls and queue depth per dependency",
    detail:
      "Prevents one slow upstream from exhausting sockets or worker capacity across the service. Throws BulkheadRejectedError once maxQueue or queueTimeoutMs is exceeded.",
    apis: ["bulkhead({ maxConcurrent, maxQueue })", "BulkheadRejectedError"],
  },
  {
    id: "ratelimit",
    step: "5",
    title: "rateLimiter (Outbound Quota)",
    subtitle: "Enforces partner / third-party API QPS budgets",
    detail:
      "Protects rate-capped third-party APIs (payments, SMS, LLMs) from throttling bans or overage bursts.",
    apis: ["rateLimiter()", "RedisRateLimitStore"],
  },
  {
    id: "timeout",
    step: "6",
    title: "timeout (Innermost Per-Attempt Deadline)",
    subtitle: "Applies strict per-attempt AbortSignal to fetch / RPC / DB",
    detail:
      "Passes a composed AbortSignal into the outbound operation and cancels hung attempts with ResilienceTimeoutError so outer retry can re-attempt cleanly.",
    apis: ["timeout({ timeoutMs })", "ResilienceTimeoutError", "ctx.signal"],
  },
];

const RESILIENCE_SCENARIOS_EN: readonly FlowScenario[] = [
  {
    id: "ok",
    label: "Healthy Outbound Call",
    summary:
      "Passes all 6 layers smoothly; circuit breaker records success and bulkhead releases the slot immediately.",
    path: ["fallback", "retry", "breaker", "bulkhead", "ratelimit", "timeout"],
    outcome: "success",
    outcomeBadge: "Success",
  },
  {
    id: "retry-recover",
    label: "Timeout → Retry Succeeds",
    summary:
      "Attempt 1 times out at the innermost layer; retry backs off with jitter and Attempt 2 succeeds.",
    path: ["fallback", "retry", "breaker", "bulkhead", "ratelimit", "timeout"],
    outcome: "info",
    outcomeBadge: "Recovered on #2",
    notes: {
      timeout:
        "Attempt 1 aborts via ctx.signal and throws ResilienceTimeoutError; Attempt 2 succeeds in 180ms.",
      retry:
        "Catches timeout, sleeps with full jitter, increments attempt=2, and succeeds without triggering fallback.",
    },
  },
  {
    id: "breaker-fallback",
    label: "Open Circuit + Fallback",
    summary:
      "Circuit is Open: short-circuits at Step 3, bypasses retries, and returns a clean degraded result via fallback.",
    path: ["fallback", "retry", "breaker"],
    outcome: "warn",
    outcomeBadge: "Degraded Safely",
    notes: {
      breaker: "Open state throws CircuitOpenError immediately with zero outbound network call.",
      fallback: "Catches CircuitOpenError and returns { status: 'queued_for_retry' }.",
    },
  },
  {
    id: "bulkhead-full",
    label: "Bulkhead Saturated",
    summary:
      "Concurrency and queue slots are full for this dependency; Step 4 rejects fast to protect the rest of the service.",
    path: ["fallback", "retry", "breaker", "bulkhead"],
    outcome: "error",
    outcomeBadge: "BulkheadRejected",
  },
];

export function ResiliencePipelineFlow({ lang = "zh" }: { lang?: "zh" | "en" }) {
  return (
    <InteractiveFlow
      lang={lang}
      title={
        lang === "zh"
          ? "弹性策略外到内组合管线（可交互）"
          : "Outside-In Resilience Policy Pipeline (Interactive)"
      }
      subtitle={
        lang === "zh"
          ? "点击切换正常调用、超时重试、熔断降级与舱壁拦截，看清每一层策略为什么必须按此顺序嵌套"
          : "Switch scenarios to see why fallback → retry → circuitBreaker → bulkhead → rateLimiter → timeout is ordered outside-in"
      }
      nodes={lang === "zh" ? RESILIENCE_NODES_ZH : RESILIENCE_NODES_EN}
      scenarios={lang === "zh" ? RESILIENCE_SCENARIOS_ZH : RESILIENCE_SCENARIOS_EN}
    />
  );
}

// ============================================================================
// 8. Cross-Module W3C traceparent Propagation Flow
// ============================================================================

const TRACE_NODES_ZH: readonly FlowNode[] = [
  {
    id: "ingress",
    step: "1",
    title: "入口起点（HTTP 网关 / Schedule 定时触发）",
    subtitle: "解析上游 traceparent 或为定时任务铸造全新 W3C Trace",
    detail:
      "HTTP 入口由 httpTelemetry() + httpLogging() 解析入站 W3C traceparent（00-traceId-spanId-flags）与 x-request-id 并写入 AsyncLocalStorage；定时任务则由 scheduleTraceWrapper() 在每次触发时生成独立 traceId 并绑定 scheduleId / runId。",
    apis: ["httpTelemetry()", "httpLogging()", "scheduleTraceWrapper()"],
  },
  {
    id: "cache-outbound",
    step: "2",
    title: "同步依赖（Cache 读写 & 出站 HTTP）",
    subtitle: "无需手动传参，日志与下游 Header 自动继承同一 traceId",
    detail:
      "业务代码直接调用 cache.getOrSet()，所有缓存日志自动带出 traceId/requestId，cacheTelemetry() 零业务 Key 上报命中率；调用下游支付网关时通过 telemetry.injectContext(headers) 透传 traceparent。",
    apis: ["cacheTelemetry()", "telemetry.injectContext()"],
  },
  {
    id: "queue-enq",
    step: "3",
    title: "Queue 入队自动打标（onEnqueue）",
    subtitle: "queueTraceInterceptor() 自动把 traceparent 写入 job.headers",
    detail:
      "调用 queue.enqueue() 时，拦截器从当前 AsyncLocalStorage 自动读取 traceId / spanId / requestId，并写入 job.headers['traceparent'] 与 ['x-request-id']，业务无需额外传参。",
    apis: ["queueTraceInterceptor()", "injectQueueTraceHeaders()"],
  },
  {
    id: "queue-worker",
    step: "4",
    title: "跨进程 Worker 消费还原（wrapExecution）",
    subtitle: "保留上游 traceId，生成子 spanId 并记录 parentSpanId",
    branchLabel: "跨进程 / Redis / RabbitMQ",
    detail:
      "即使 Worker 运行在完全不同的机器或容器中，queueTraceInterceptor().wrapExecution 也会还原上游 traceId 与 requestId，并自动绑定 { traceId, spanId, parentSpanId, queue, jobId, jobName, attempt }。",
    apis: ["queueTraceInterceptor()", "withJobLogContext()", "queueTelemetry()"],
  },
  {
    id: "storage",
    step: "5",
    title: "Storage 对象存储归档",
    subtitle: "storageTelemetry() 记录耗时与字节数，日志自动关联同 traceId",
    detail:
      "Worker 将订单凭证写入本地或 S3/R2 存储时，storageTelemetry() 自动上报操作耗时与字节数，关联当前活跃 Span。",
    apis: ["storage.put()", "storageTelemetry()"],
  },
  {
    id: "email",
    step: "6",
    title: "Email 邮件投递透传（emailTraceHook）",
    subtitle: "自动注入邮件头 traceparent 与 X-Request-Id（零 PII 指标）",
    detail:
      "发信前由 emailTraceHook() 自动附加追踪头（不覆盖显式传入的自定义头），emailTelemetry() 以零 PII 原则记录发信耗时、收件人数与稳定错误码。",
    apis: ["emailTraceHook()", "emailTelemetry()"],
  },
];

const TRACE_SCENARIOS_ZH: readonly FlowScenario[] = [
  {
    id: "http-async",
    label: "HTTP 下单 → 异步发信全链路",
    summary:
      "一条 W3C traceId 贯穿 HTTP → Cache → Queue 入队 → 跨进程 Worker → Storage → Email，零手动传参！",
    path: ["ingress", "cache-outbound", "queue-enq", "queue-worker", "storage", "email"],
    outcome: "success",
    outcomeBadge: "6 跳同一 traceId",
  },
  {
    id: "schedule-root",
    label: "定时任务独立 Trace 起点",
    summary:
      "每日对账定时任务由 scheduleTraceWrapper() 生成新 traceId，其触发的队列与邮件自动继承。",
    path: ["ingress", "queue-enq", "queue-worker", "email"],
    outcome: "info",
    outcomeBadge: "Schedule → Email 串联",
    notes: {
      ingress:
        "scheduleTraceWrapper() 为本次定时运行铸造全新 traceId，并写入 scheduleId / runId / attempt。",
    },
  },
  {
    id: "sync-only",
    label: "纯同步查询（HTTP → Cache）",
    summary: "查询接口仅访问缓存与出站服务，无需投递异步任务，traceparent 直接在同步链路内闭合。",
    path: ["ingress", "cache-outbound"],
    outcome: "success",
    outcomeBadge: "同步链路闭合",
  },
];

const TRACE_NODES_EN: readonly FlowNode[] = [
  {
    id: "ingress",
    step: "1",
    title: "Ingress Root (HTTP Edge / Schedule Trigger)",
    subtitle: "Extracts incoming traceparent or mints a fresh W3C trace",
    detail:
      "HTTP requests extract W3C traceparent and x-request-id via httpTelemetry() + httpLogging() into AsyncLocalStorage. Scheduled jobs mint a fresh traceId via scheduleTraceWrapper() with scheduleId/runId.",
    apis: ["httpTelemetry()", "httpLogging()", "scheduleTraceWrapper()"],
  },
  {
    id: "cache-outbound",
    step: "2",
    title: "Sync Dependencies (Cache & Outbound HTTP)",
    subtitle: "Zero manual plumbing — logs & outbound headers inherit traceId",
    detail:
      "Cache logs carry traceId automatically while cacheTelemetry() tracks hit/miss without leaking keys. Outbound calls forward traceparent via telemetry.injectContext(headers).",
    apis: ["cacheTelemetry()", "telemetry.injectContext()"],
  },
  {
    id: "queue-enq",
    step: "3",
    title: "Queue Enqueue Injection (onEnqueue)",
    subtitle: "queueTraceInterceptor() stamps traceparent into job.headers",
    detail:
      "Automatically reads traceId/spanId/requestId from AsyncLocalStorage and injects job.headers['traceparent'] and ['x-request-id'].",
    apis: ["queueTraceInterceptor()", "injectQueueTraceHeaders()"],
  },
  {
    id: "queue-worker",
    step: "4",
    title: "Cross-Process Worker Restoration (wrapExecution)",
    subtitle: "Restores upstream traceId with child spanId & parentSpanId",
    branchLabel: "Cross-Process Async",
    detail:
      "Restores upstream traceId/requestId on remote workers and binds { traceId, spanId, parentSpanId, queue, jobId, jobName, attempt } automatically.",
    apis: ["queueTraceInterceptor()", "withJobLogContext()", "queueTelemetry()"],
  },
  {
    id: "storage",
    step: "5",
    title: "Storage Artifact Archiving",
    subtitle: "storageTelemetry() records duration & bytes under same trace",
    detail:
      "Archives receipts to local disk or S3/R2 while storageTelemetry() captures latency and payload size correlated with the active span.",
    apis: ["storage.put()", "storageTelemetry()"],
  },
  {
    id: "email",
    step: "6",
    title: "Email Delivery Propagation (emailTraceHook)",
    subtitle: "Injects traceparent & X-Request-Id email headers (zero PII metrics)",
    detail:
      "emailTraceHook() attaches trace headers without overwriting explicit ones, while emailTelemetry() tracks duration, recipient count, and error codes with zero PII.",
    apis: ["emailTraceHook()", "emailTelemetry()"],
  },
];

const TRACE_SCENARIOS_EN: readonly FlowScenario[] = [
  {
    id: "http-async",
    label: "HTTP Checkout → Async Email",
    summary:
      "One continuous W3C traceId flows across HTTP, Cache, Queue, Worker, Storage, and Email automatically.",
    path: ["ingress", "cache-outbound", "queue-enq", "queue-worker", "storage", "email"],
    outcome: "success",
    outcomeBadge: "6 Hops, 1 traceId",
  },
  {
    id: "schedule-root",
    label: "Scheduled Job Root Trace",
    summary:
      "scheduleTraceWrapper() mints a fresh traceId that propagates cleanly into downstream Queue and Email calls.",
    path: ["ingress", "queue-enq", "queue-worker", "email"],
    outcome: "info",
    outcomeBadge: "Schedule → Email",
  },
  {
    id: "sync-only",
    label: "Sync Read (HTTP → Cache)",
    summary:
      "Read-only endpoints close their trace cleanly within the synchronous HTTP and Cache hop.",
    path: ["ingress", "cache-outbound"],
    outcome: "success",
    outcomeBadge: "Sync Trace Closed",
  },
];

export function TracePropagationFlow({ lang = "zh" }: { lang?: "zh" | "en" }) {
  return (
    <InteractiveFlow
      lang={lang}
      title={
        lang === "zh"
          ? "端到端 W3C traceparent 全链路透传（可交互）"
          : "End-to-End W3C traceparent Propagation (Interactive)"
      }
      subtitle={
        lang === "zh"
          ? "点击切换入口类型，观察同一条 traceId 如何无需传参自动跨越 HTTP、缓存、队列、存储与邮件"
          : "Switch entry points to trace how one W3C traceId crosses HTTP, Cache, Queue, Storage, and Email without manual plumbing"
      }
      nodes={lang === "zh" ? TRACE_NODES_ZH : TRACE_NODES_EN}
      scenarios={lang === "zh" ? TRACE_SCENARIOS_ZH : TRACE_SCENARIOS_EN}
    />
  );
}
