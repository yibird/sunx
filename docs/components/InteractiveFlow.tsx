import { useState, type CSSProperties } from "react";

export interface FlowNode {
  readonly id: string;
  readonly step: string;
  readonly title: string;
  readonly subtitle: string;
  readonly detail: string;
  readonly apis?: readonly string[];
  readonly branchLabel?: string;
}

export interface FlowScenario {
  readonly id: string;
  readonly label: string;
  readonly summary: string;
  /** Ordered node IDs traversed in this scenario (last node is the terminal point). */
  readonly path: readonly string[];
  /** Optional per-node override notes specific to this scenario. */
  readonly notes?: Readonly<Record<string, string>>;
  /** Optional tone for the terminal node badge. */
  readonly outcome?: "success" | "warn" | "error" | "info";
  /** Short outcome tag shown on the final node in this scenario (e.g. "200 OK", "503", "404"). */
  readonly outcomeBadge?: string;
}

export interface InteractiveFlowProps {
  readonly title: string;
  readonly subtitle?: string;
  readonly lang?: "zh" | "en";
  readonly nodes: readonly FlowNode[];
  readonly scenarios: readonly FlowScenario[];
}

const OUTCOME_COLORS: Record<
  NonNullable<FlowScenario["outcome"]>,
  { bg: string; border: string; text: string }
> = {
  success: { bg: "rgba(16, 185, 129, 0.14)", border: "#10b981", text: "#059669" },
  info: { bg: "rgba(59, 130, 246, 0.14)", border: "#3b82f6", text: "#2563eb" },
  warn: { bg: "rgba(245, 158, 11, 0.16)", border: "#f59e0b", text: "#d97706" },
  error: { bg: "rgba(239, 68, 68, 0.14)", border: "#ef4444", text: "#dc2626" },
};

export function InteractiveFlow({
  title,
  subtitle,
  lang = "zh",
  nodes,
  scenarios,
}: InteractiveFlowProps) {
  const isZh = lang === "zh";
  const [scenarioId, setScenarioId] = useState<string>(scenarios[0]!.id);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const [inspectedId, setInspectedId] = useState<string>(scenarios[0]!.path[0] ?? nodes[0]!.id);

  const scenario = scenarios.find((s) => s.id === scenarioId) ?? scenarios[0]!;
  const pathSet = new Set(scenario.path);
  const terminalId = scenario.path[scenario.path.length - 1];
  const outcomeStyle = OUTCOME_COLORS[scenario.outcome ?? "info"];

  // When stepping, only nodes up to activeIndex are highlighted as "reached".
  const reachedSet =
    activeIndex === null
      ? pathSet
      : new Set(scenario.path.slice(0, Math.min(activeIndex + 1, scenario.path.length)));

  const currentFocusId =
    activeIndex !== null
      ? scenario.path[Math.min(activeIndex, scenario.path.length - 1)]!
      : inspectedId;
  const inspectedNode = nodes.find((n) => n.id === currentFocusId) ?? nodes[0]!;
  const scenarioNote = scenario.notes?.[inspectedNode.id];

  const handleSelectScenario = (nextId: string) => {
    const nextScenario = scenarios.find((s) => s.id === nextId) ?? scenarios[0]!;
    setScenarioId(nextId);
    setActiveIndex(null);
    setInspectedId(
      nextScenario.path[nextScenario.path.length - 1] ?? nextScenario.path[0] ?? nodes[0]!.id,
    );
  };

  const handleStepPrev = () => {
    if (activeIndex === null) {
      const idx = Math.max(0, scenario.path.length - 2);
      setActiveIndex(idx);
      setInspectedId(scenario.path[idx]!);
      return;
    }
    const prev = Math.max(0, activeIndex - 1);
    setActiveIndex(prev);
    setInspectedId(scenario.path[prev]!);
  };

  const handleStepNext = () => {
    if (activeIndex === null) {
      setActiveIndex(0);
      setInspectedId(scenario.path[0]!);
      return;
    }
    const next = Math.min(scenario.path.length - 1, activeIndex + 1);
    setActiveIndex(next);
    setInspectedId(scenario.path[next]!);
  };

  const handleShowFull = () => {
    setActiveIndex(null);
  };

  const tabStyle = (active: boolean): CSSProperties => ({
    padding: "6px 12px",
    borderRadius: "999px",
    border: active ? "1px solid #ff6b00" : "1px solid var(--rp-c-divider-light, #e2e8f0)",
    background: active
      ? "linear-gradient(90deg, rgba(255,122,0,0.14), rgba(229,46,113,0.12))"
      : "var(--rp-c-bg, #fff)",
    color: active ? "#ff6b00" : "var(--rp-c-text-2, #64748b)",
    fontWeight: active ? 600 : 500,
    fontSize: "12.5px",
    cursor: "pointer",
    transition: "all 0.15s ease",
  });

  const ctrlBtnStyle = (disabled = false): CSSProperties => ({
    padding: "4px 10px",
    borderRadius: "6px",
    border: "1px solid var(--rp-c-divider-light, #e2e8f0)",
    background: "var(--rp-c-bg, #fff)",
    color: disabled ? "var(--rp-c-text-3, #94a3b8)" : "var(--rp-c-text-1, #1e293b)",
    fontSize: "12px",
    fontWeight: 500,
    cursor: disabled ? "not-allowed" : "pointer",
    opacity: disabled ? 0.55 : 1,
  });

  return (
    <div
      style={{
        margin: "20px 0 28px",
        padding: "18px 20px",
        borderRadius: "14px",
        border: "1px solid var(--rp-c-divider-light, #e2e8f0)",
        background: "var(--rp-c-bg-soft, #f8fafc)",
      }}
    >
      {/* Header */}
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          justifyContent: "space-between",
          alignItems: "flex-start",
          gap: "12px",
          marginBottom: "14px",
        }}
      >
        <div>
          <div style={{ fontSize: "15px", fontWeight: 700, color: "var(--rp-c-text-1)" }}>
            {title}
          </div>
          {subtitle && (
            <div
              style={{ fontSize: "12.5px", color: "var(--rp-c-text-2, #64748b)", marginTop: "3px" }}
            >
              {subtitle}
            </div>
          )}
        </div>

        {/* Stepper Controls */}
        <div style={{ display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap" }}>
          {activeIndex !== null && (
            <span
              style={{
                fontSize: "11.5px",
                fontWeight: 600,
                padding: "3px 8px",
                borderRadius: "999px",
                background: "rgba(255, 107, 0, 0.12)",
                color: "#ff6b00",
              }}
            >
              {isZh
                ? `第 ${activeIndex + 1} / ${scenario.path.length} 步`
                : `Step ${activeIndex + 1} / ${scenario.path.length}`}
            </span>
          )}
          <button
            type="button"
            style={ctrlBtnStyle(activeIndex === 0)}
            disabled={activeIndex === 0}
            onClick={handleStepPrev}
          >
            {isZh ? "← 上一步" : "← Prev"}
          </button>
          <button
            type="button"
            style={ctrlBtnStyle(activeIndex === scenario.path.length - 1)}
            disabled={activeIndex === scenario.path.length - 1}
            onClick={handleStepNext}
          >
            {activeIndex === null
              ? isZh
                ? "▶ 单步演示"
                : "▶ Step Through"
              : isZh
                ? "下一步 →"
                : "Next →"}
          </button>
          {activeIndex !== null && (
            <button type="button" style={ctrlBtnStyle(false)} onClick={handleShowFull}>
              {isZh ? "显示全路径" : "Full Path"}
            </button>
          )}
        </div>
      </div>

      {/* Scenario selector */}
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: "8px",
          alignItems: "center",
          marginBottom: "12px",
        }}
      >
        <span style={{ fontSize: "12px", fontWeight: 600, color: "var(--rp-c-text-2, #64748b)" }}>
          {isZh ? "切换场景：" : "Scenario:"}
        </span>
        {scenarios.map((item) => (
          <button
            key={item.id}
            type="button"
            style={tabStyle(item.id === scenario.id)}
            onClick={() => handleSelectScenario(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>

      {/* Scenario summary bar */}
      <div
        style={{
          padding: "9px 12px",
          borderRadius: "8px",
          background: outcomeStyle.bg,
          border: `1px solid ${outcomeStyle.border}`,
          fontSize: "12.5px",
          color: "var(--rp-c-text-1)",
          marginBottom: "16px",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: "10px",
          flexWrap: "wrap",
        }}
      >
        <span>{scenario.summary}</span>
        {scenario.outcomeBadge && (
          <span
            style={{
              padding: "2px 8px",
              borderRadius: "999px",
              fontSize: "11.5px",
              fontWeight: 700,
              background: outcomeStyle.border,
              color: "#ffffff",
              whiteSpace: "nowrap",
            }}
          >
            {scenario.outcomeBadge}
          </span>
        )}
      </div>

      {/* Interactive Flowchart Nodes + Inspector split */}
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: "16px",
          alignItems: "flex-start",
        }}
      >
        {/* Left: Flowchart Spine */}
        <div
          style={{
            flex: "1.35 1 320px",
            minWidth: 0,
            display: "flex",
            flexDirection: "column",
            alignItems: "stretch",
          }}
        >
          {nodes.map((node, index) => {
            const inPath = pathSet.has(node.id);
            const reached = reachedSet.has(node.id);
            const isSelected = node.id === currentFocusId;
            const isTerminal = node.id === terminalId && reached;
            const orderInPath = scenario.path.indexOf(node.id);
            const nextPathNodeId =
              orderInPath >= 0 && orderInPath < scenario.path.length - 1
                ? scenario.path[orderInPath + 1]
                : undefined;
            const directNext = index < nodes.length - 1 ? nodes[index + 1] : undefined;
            const jumpsOver = Boolean(
              reached && nextPathNodeId && directNext && directNext.id !== nextPathNodeId,
            );
            const jumpTargetNode = jumpsOver
              ? nodes.find((n) => n.id === nextPathNodeId)
              : undefined;
            const arrowActive = Boolean(
              reached &&
              directNext &&
              nextPathNodeId === directNext.id &&
              reachedSet.has(directNext.id),
            );

            const borderColor = isSelected
              ? "#ff6b00"
              : isTerminal
                ? outcomeStyle.border
                : reached
                  ? "rgba(255, 107, 0, 0.55)"
                  : "var(--rp-c-divider-light, #e2e8f0)";

            const cardBg = isSelected
              ? "var(--rp-c-bg, #ffffff)"
              : reached
                ? "var(--rp-c-bg, #ffffff)"
                : "transparent";

            return (
              <div
                key={node.id}
                style={{ display: "flex", flexDirection: "column", alignItems: "center" }}
              >
                <button
                  type="button"
                  onClick={() => {
                    if (activeIndex !== null && orderInPath >= 0) {
                      setActiveIndex(orderInPath);
                    } else {
                      setActiveIndex(null);
                    }
                    setInspectedId(node.id);
                  }}
                  style={{
                    width: "100%",
                    textAlign: "left",
                    padding: "10px 13px",
                    borderRadius: "10px",
                    border: `${isSelected ? "2px" : "1px"} solid ${borderColor}`,
                    background: cardBg,
                    opacity: inPath ? (reached ? 1 : 0.55) : 0.36,
                    cursor: "pointer",
                    transition: "all 0.16s ease",
                    boxShadow: isSelected ? "0 4px 14px rgba(255, 107, 0, 0.14)" : "none",
                    display: "flex",
                    alignItems: "center",
                    gap: "11px",
                  }}
                >
                  {/* Step circle */}
                  <span
                    style={{
                      flexShrink: 0,
                      minWidth: "26px",
                      height: "26px",
                      padding: "0 6px",
                      borderRadius: "999px",
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "center",
                      fontSize: "11.5px",
                      fontWeight: 700,
                      background: isSelected
                        ? "linear-gradient(135deg, #ff7a00, #e52e71)"
                        : reached
                          ? "rgba(255, 107, 0, 0.14)"
                          : "var(--rp-c-bg-mute, rgba(148,163,184,0.18))",
                      color: isSelected
                        ? "#ffffff"
                        : reached
                          ? "#ff6b00"
                          : "var(--rp-c-text-2, #64748b)",
                    }}
                  >
                    {node.step}
                  </span>

                  {/* Node titles */}
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div
                      style={{
                        fontSize: "13.5px",
                        fontWeight: 600,
                        color: "var(--rp-c-text-1)",
                        display: "flex",
                        alignItems: "center",
                        gap: "6px",
                        flexWrap: "wrap",
                      }}
                    >
                      <span>{node.title}</span>
                      {node.branchLabel && (
                        <span
                          style={{
                            fontSize: "10.5px",
                            padding: "1px 6px",
                            borderRadius: "4px",
                            background: "var(--rp-c-bg-mute, rgba(148,163,184,0.18))",
                            color: "var(--rp-c-text-2, #64748b)",
                            fontWeight: 500,
                          }}
                        >
                          {node.branchLabel}
                        </span>
                      )}
                    </div>
                    <div
                      style={{
                        fontSize: "12px",
                        color: "var(--rp-c-text-2, #64748b)",
                        marginTop: "2px",
                        lineHeight: 1.4,
                      }}
                    >
                      {node.subtitle}
                    </div>
                  </div>

                  {/* Status pill */}
                  <span
                    style={{
                      flexShrink: 0,
                      fontSize: "11px",
                      fontWeight: 600,
                      padding: "2px 7px",
                      borderRadius: "999px",
                      background: isTerminal
                        ? outcomeStyle.bg
                        : inPath
                          ? "rgba(255, 107, 0, 0.1)"
                          : "var(--rp-c-bg-mute, rgba(148,163,184,0.14))",
                      color: isTerminal
                        ? outcomeStyle.text
                        : inPath
                          ? "#ff6b00"
                          : "var(--rp-c-text-3, #94a3b8)",
                    }}
                  >
                    {isTerminal
                      ? isZh
                        ? "终点"
                        : "End"
                      : inPath
                        ? `#${orderInPath + 1}`
                        : isZh
                          ? "跳过"
                          : "Skip"}
                  </span>
                </button>

                {/* Optional Branch-Skip Jump Hint */}
                {jumpTargetNode && (
                  <div
                    style={{
                      marginTop: "4px",
                      padding: "2px 9px",
                      borderRadius: "999px",
                      fontSize: "11px",
                      fontWeight: 600,
                      background: "rgba(255, 107, 0, 0.12)",
                      color: "#ff6b00",
                      border: "1px dashed rgba(255, 107, 0, 0.45)",
                    }}
                  >
                    {isZh
                      ? `⤵ 跳过中间阶段，直达「${jumpTargetNode.step}. ${jumpTargetNode.title}」`
                      : `⤵ Skips intermediate stages → "${jumpTargetNode.step}. ${jumpTargetNode.title}"`}
                  </div>
                )}

                {/* SVG Arrow Connector */}
                {index < nodes.length - 1 && (
                  <svg
                    width="20"
                    height="18"
                    viewBox="0 0 20 18"
                    fill="none"
                    style={{ display: "block", margin: "1px 0" }}
                    aria-hidden="true"
                  >
                    <path
                      d="M10 1V14M10 14L5.5 9.5M10 14L14.5 9.5"
                      stroke={arrowActive ? "#ff6b00" : "#94a3b8"}
                      strokeOpacity={arrowActive ? 0.9 : 0.35}
                      strokeWidth="1.8"
                      strokeDasharray={arrowActive ? undefined : "2 2"}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                )}
              </div>
            );
          })}
        </div>

        {/* Right: Node Inspector Card */}
        <div
          style={{
            flex: "1 1 260px",
            minWidth: 0,
            position: "sticky",
            top: "84px",
            padding: "16px",
            borderRadius: "12px",
            border: "1px solid var(--rp-c-divider-light, #e2e8f0)",
            background: "var(--rp-c-bg, #ffffff)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "8px" }}>
            <span
              style={{
                padding: "2px 8px",
                borderRadius: "6px",
                fontSize: "11px",
                fontWeight: 700,
                background: "linear-gradient(135deg, #ff7a00, #e52e71)",
                color: "#ffffff",
              }}
            >
              {isZh ? `步骤 ${inspectedNode.step}` : `Step ${inspectedNode.step}`}
            </span>
            <span style={{ fontSize: "14.5px", fontWeight: 700, color: "var(--rp-c-text-1)" }}>
              {inspectedNode.title}
            </span>
          </div>

          <p
            style={{
              margin: "0 0 12px",
              fontSize: "13px",
              lineHeight: 1.65,
              color: "var(--rp-c-text-1)",
            }}
          >
            {inspectedNode.detail}
          </p>

          {scenarioNote && (
            <div
              style={{
                padding: "10px 12px",
                borderRadius: "8px",
                background: "rgba(255, 107, 0, 0.08)",
                borderLeft: "3px solid #ff6b00",
                fontSize: "12.5px",
                lineHeight: 1.55,
                color: "var(--rp-c-text-1)",
                marginBottom: "12px",
              }}
            >
              <strong style={{ color: "#ff6b00" }}>
                {isZh ? "当前场景表现：" : "In this scenario: "}
              </strong>
              {scenarioNote}
            </div>
          )}

          {!pathSet.has(inspectedNode.id) && (
            <div
              style={{
                padding: "8px 10px",
                borderRadius: "8px",
                background: "var(--rp-c-bg-soft, #f8fafc)",
                fontSize: "12px",
                color: "var(--rp-c-text-2, #64748b)",
                marginBottom: "12px",
              }}
            >
              {isZh
                ? "在当前所选场景中，此节点被短路跳过，不会执行。"
                : "In the selected scenario, this stage is bypassed and never executes."}
            </div>
          )}

          {inspectedNode.apis && inspectedNode.apis.length > 0 && (
            <div>
              <div
                style={{
                  fontSize: "11.5px",
                  fontWeight: 600,
                  color: "var(--rp-c-text-2, #64748b)",
                  marginBottom: "6px",
                }}
              >
                {isZh ? "相关 API / 选项" : "Related APIs / Options"}
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                {inspectedNode.apis.map((api) => (
                  <code
                    key={api}
                    style={{
                      fontSize: "11.5px",
                      padding: "2px 7px",
                      borderRadius: "5px",
                      background: "var(--rp-c-bg-soft, #f1f5f9)",
                      color: "var(--rp-c-text-1)",
                      border: "1px solid var(--rp-c-divider-light, #e2e8f0)",
                    }}
                  >
                    {api}
                  </code>
                ))}
              </div>
            </div>
          )}

          <div
            style={{
              marginTop: "14px",
              paddingTop: "10px",
              borderTop: "1px dashed var(--rp-c-divider-light, #e2e8f0)",
              fontSize: "11.5px",
              color: "var(--rp-c-text-2, #64748b)",
            }}
          >
            {isZh
              ? "提示：点击左侧任意节点查看详细说明，或切换上方场景对比不同路径。"
              : "Tip: Click any node on the left to inspect it, or switch scenarios above to trace different execution paths."}
          </div>
        </div>
      </div>
    </div>
  );
}
