import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unlink } from "node:fs/promises";
import {
  clusterServerSettings,
  clusterWorkerId,
  isClusterWorker,
  serveCluster,
} from "../src/cluster.ts";

test("cluster env helpers read worker identity and merge reusePort settings", () => {
  const prev = {
    SUNX_CLUSTER_WORKER: process.env.SUNX_CLUSTER_WORKER,
    SUNX_CLUSTER_WORKER_ID: process.env.SUNX_CLUSTER_WORKER_ID,
    SUNX_REUSE_PORT: process.env.SUNX_REUSE_PORT,
    SUNX_CLUSTER_PORT: process.env.SUNX_CLUSTER_PORT,
    SUNX_CLUSTER_HOSTNAME: process.env.SUNX_CLUSTER_HOSTNAME,
  };
  try {
    delete process.env.SUNX_CLUSTER_WORKER;
    delete process.env.SUNX_CLUSTER_WORKER_ID;
    delete process.env.SUNX_REUSE_PORT;
    delete process.env.SUNX_CLUSTER_PORT;
    delete process.env.SUNX_CLUSTER_HOSTNAME;
    expect(isClusterWorker()).toBe(false);
    expect(clusterWorkerId()).toBeUndefined();
    expect(clusterServerSettings({ port: 3000 })).toEqual({ port: 3000 });

    process.env.SUNX_CLUSTER_WORKER = "1";
    process.env.SUNX_CLUSTER_WORKER_ID = "2";
    process.env.SUNX_REUSE_PORT = "1";
    process.env.SUNX_CLUSTER_PORT = "4123";
    process.env.SUNX_CLUSTER_HOSTNAME = "127.0.0.1";
    expect(isClusterWorker()).toBe(true);
    expect(clusterWorkerId()).toBe(2);
    expect(clusterServerSettings({ port: 3000 })).toEqual({
      port: 4123,
      hostname: "127.0.0.1",
      reusePort: true,
    });
    expect(clusterServerSettings({ reusePort: false }).reusePort).toBe(false);
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("serveCluster validates options eagerly", async () => {
  await expect(serveCluster({ entry: "" })).rejects.toThrow(/entry/);
  await expect(serveCluster({ entry: "x.ts", workers: 0 })).rejects.toThrow(/workers/);
  await expect(serveCluster({ entry: "x.ts", maxRestarts: -1 })).rejects.toThrow(/maxRestarts/);
  await expect(serveCluster({ entry: "x.ts", shutdownTimeoutMs: 0 })).rejects.toThrow(
    /shutdownTimeoutMs/,
  );
});

test("serveCluster spawns workers, performs rolling reload, and closes cleanly", async () => {
  const entry = join(tmpdir(), `sunx-cluster-worker-${Date.now()}.ts`);
  await Bun.write(
    entry,
    `
const id = Number(process.env.SUNX_CLUSTER_WORKER_ID ?? "0");
const srv = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch() {
    return new Response("worker:" + id + ":" + process.pid);
  },
});
await Bun.sleep(10);
process.on("SIGTERM", () => {
  srv.stop(true);
  process.exit(0);
});
`,
  );
  try {
    const cluster = await serveCluster({
      entry,
      workers: 2,
      reusePort: false,
      signals: false,
      shutdownTimeoutMs: 2_000,
    });
    expect(cluster.workers.length).toBe(2);
    const initialPids = cluster.workers.map((w) => w.pid);
    expect(initialPids[0]).not.toBe(initialPids[1]);

    await cluster.reload();
    expect(cluster.workers.length).toBe(2);
    const reloadedPids = cluster.workers.map((w) => w.pid);
    expect(reloadedPids[0]).not.toBe(initialPids[0]);
    expect(reloadedPids[1]).not.toBe(initialPids[1]);

    await cluster.close();
    expect(cluster.workers.length).toBe(0);
  } finally {
    await unlink(entry).catch(() => undefined);
  }
});
