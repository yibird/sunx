// @sunxjs/transform-ignore

export function renderDevToolsHtml(basePath: string): string {
  const safeBase = JSON.stringify(basePath.replace(/\/$/, ""));
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Sunx DevTools</title>
<style>
  :root { color-scheme: dark; --bg: #0b0d12; --panel: #131722; --line: #232a3b; --text: #e6ebf5; --muted: #8b95ad; --accent: #f59e0b; --ok: #22c55e; --err: #ef4444; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 13px/1.5 ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); }
  header { display: flex; align-items: center; justify-content: space-between; padding: 14px 20px; border-bottom: 1px solid var(--line); background: var(--panel); }
  header h1 { margin: 0; font-size: 16px; display: flex; gap: 8px; align-items: center; }
  header .dot { width: 8px; height: 8px; border-radius: 99px; background: var(--ok); display: inline-block; }
  nav { display: flex; gap: 6px; padding: 10px 20px; border-bottom: 1px solid var(--line); background: #0f131c; }
  nav button { background: transparent; border: 1px solid transparent; color: var(--muted); padding: 6px 12px; border-radius: 6px; cursor: pointer; font-weight: 500; }
  nav button.active { color: var(--text); background: var(--panel); border-color: var(--line); }
  main { padding: 20px; max-width: 1200px; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; margin-bottom: 20px; }
  .card { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 14px; }
  .card .label { color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: .04em; }
  .card .value { font-size: 22px; font-weight: 700; margin-top: 4px; color: var(--accent); }
  table { width: 100%; border-collapse: collapse; background: var(--panel); border: 1px solid var(--line); border-radius: 8px; overflow: hidden; }
  th, td { text-align: left; padding: 8px 12px; border-bottom: 1px solid var(--line); font-family: ui-monospace, SFMono-Regular, monospace; font-size: 12px; }
  th { color: var(--muted); font-family: inherit; font-weight: 600; background: #10141e; }
  .badge { display: inline-block; padding: 2px 6px; border-radius: 4px; font-size: 11px; background: #1e2636; color: #93c5fd; }
  .badge.static { color: #86efac; }
  .badge.err { color: #fca5a5; }
  .hidden { display: none; }
  pre { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 14px; overflow: auto; font-size: 12px; }
  button.action { background: #1e2636; color: var(--text); border: 1px solid var(--line); padding: 4px 10px; border-radius: 5px; cursor: pointer; }
</style>
</head>
<body>
<header>
  <h1><span class="dot"></span> Sunx DevTools</h1>
  <span id="status" style="color:var(--muted)">Connecting...</span>
</header>
<nav>
  <button class="active" data-tab="overview">Overview</button>
  <button data-tab="routes">Routes</button>
  <button data-tab="traces">Traces</button>
  <button data-tab="graph">DI Graph</button>
  <button data-tab="schedules">Schedules</button>
  <button data-tab="logs">Logs</button>
</nav>
<main>
  <section id="tab-overview">
    <div class="cards" id="cards"></div>
  </section>
  <section id="tab-routes" class="hidden"></section>
  <section id="tab-traces" class="hidden"></section>
  <section id="tab-graph" class="hidden"></section>
  <section id="tab-schedules" class="hidden"></section>
  <section id="tab-logs" class="hidden"></section>
</main>
<script>
const BASE = ${safeBase};
const tabs = ["overview", "routes", "traces", "graph", "schedules", "logs"];
document.querySelectorAll("nav button").forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll("nav button").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    const target = btn.getAttribute("data-tab");
    tabs.forEach((t) => document.getElementById("tab-" + t).classList.toggle("hidden", t !== target));
    loadTab(target);
  };
});
async function getJson(p) { return (await fetch(BASE + p)).json(); }
function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;" }[c])); }
async function loadTab(tab) {
  if (tab === "overview") {
    const d = await getJson("/api/overview");
    document.getElementById("cards").innerHTML = [
      ["Uptime", Math.round(d.uptimeMs / 1000) + "s"],
      ["RSS", d.memoryMiB.rss + " MiB"],
      ["Routes", d.routeCount],
      ["Traces", d.latency.count],
      ["P50 Latency", d.latency.p50Ms + " ms"],
      ["P95 Latency", d.latency.p95Ms + " ms"],
      ["Errors (4xx/5xx)", d.latency.errorCount],
    ].map(([k,v]) => '<div class="card"><div class="label">' + esc(k) + '</div><div class="value">' + esc(v) + '</div></div>').join("");
  } else if (tab === "routes") {
    const d = await getJson("/api/routes");
    const rows = d.routes.map((r) => '<tr><td>' + esc(r.sse ? "SSE" : r.method) + '</td><td>' + esc(r.path) + '</td><td><span class="badge ' + esc(r.tier) + '">' + esc(r.tier) + '</span></td><td>' + esc(r.middlewareCount) + '</td><td>' + esc(r.timeout) + 'ms</td><td>' + esc(r.controller + "." + r.handler) + '</td></tr>').join("");
    document.getElementById("tab-routes").innerHTML = "<table><thead><tr><th>Method</th><th>Path</th><th>Tier</th><th>MW</th><th>Timeout</th><th>Handler</th></tr></thead><tbody>" + rows + "</tbody></table>";
  } else if (tab === "traces") {
    const d = await getJson("/api/traces");
    const rows = d.traces.map((t) => '<tr><td>' + esc(t.timestamp.slice(11,23)) + '</td><td>' + esc(t.method) + '</td><td>' + esc(t.path) + '</td><td><span class="badge ' + (t.status >= 400 ? "err" : "static") + '">' + esc(t.status) + '</span></td><td>' + esc(t.durationMs) + 'ms</td></tr>').join("");
    document.getElementById("tab-traces").innerHTML = "<table><thead><tr><th>Time</th><th>Method</th><th>Path</th><th>Status</th><th>Duration</th></tr></thead><tbody>" + rows + "</tbody></table>";
  } else if (tab === "graph") {
    const d = await getJson("/api/graph");
    document.getElementById("tab-graph").innerHTML = "<pre>" + esc(JSON.stringify(d, null, 2)) + "</pre>";
  } else if (tab === "schedules") {
    const d = await getJson("/api/schedules");
    if (!d.enabled) { document.getElementById("tab-schedules").innerHTML = "<pre>No scheduler attached to DevToolsModule.</pre>"; return; }
    const rows = d.schedules.map((s) => '<tr><td>' + esc(s.id ?? s.name ?? "?") + '</td><td><button class="action" onclick="triggerJob(' + JSON.stringify(s.id ?? s.name ?? "") + ')">Trigger</button></td></tr>').join("");
    document.getElementById("tab-schedules").innerHTML = "<table><thead><tr><th>Schedule</th><th>Action</th></tr></thead><tbody>" + rows + "</tbody></table>";
  } else if (tab === "logs") {
    const d = await getJson("/api/logs");
    const rows = d.logs.map((l) => '<tr><td>' + esc(l.timestamp.slice(11,23)) + '</td><td>' + esc(l.level) + '</td><td>' + esc(l.message) + '</td></tr>').join("");
    document.getElementById("tab-logs").innerHTML = "<table><thead><tr><th>Time</th><th>Level</th><th>Message</th></tr></thead><tbody>" + rows + "</tbody></table>";
  }
}
window.triggerJob = async (id) => { await fetch(BASE + "/api/schedules/" + encodeURIComponent(id) + "/trigger", { method: "POST" }); };
loadTab("overview");
const es = new EventSource(BASE + "/api/events");
es.onopen = () => { document.getElementById("status").textContent = "Live SSE connected"; };
es.onerror = () => { document.getElementById("status").textContent = "Disconnected"; };
es.onmessage = () => {};
</script>
</body>
</html>`;
}
