import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createApp, createLogger, defineModule, Injectable } from "@sunxjs/core";
import {
  LocalStorageDriver,
  MemoryStorageDriver,
  Storage,
  StorageManager,
  StorageModule,
} from "@sunxjs/storage";

@Injectable(Storage, StorageManager)
class DocumentService {
  constructor(
    private readonly defaultStorage: Storage,
    private readonly manager: StorageManager,
  ) {}

  async saveDraft(tenantId: string, name: string, payload: Record<string, unknown>) {
    const tenantBucket = this.defaultStorage.scope(`tenants/${tenantId}`);
    return tenantBucket.put(name, JSON.stringify(payload, null, 2), {
      contentType: "application/json; charset=utf-8",
    });
  }

  async archiveToLocal(key: string, content: string) {
    const localDisk = this.manager.disk("archive");
    return localDisk.put(key, content);
  }
}

const tempRoot = await mkdtemp(path.join(os.tmpdir(), "sunx-storage-example-"));

const storageModule = StorageModule.forRoot({
  default: "memory",
  disks: {
    memory: {
      driver: new MemoryStorageDriver({ maxBytes: 4 * 1024 * 1024 }),
      prefix: "example",
      maxObjectSize: 1024 * 1024,
      ownsDriver: true,
    },
    archive: {
      driver: new LocalStorageDriver({
        root: tempRoot,
        cleanupEmptyDirs: true,
        presign: (key, options) =>
          `https://files.example.internal/${key}?method=${options?.method ?? "GET"}&ttl=${options?.expiresInSeconds ?? 900}`,
      }),
      ownsDriver: true,
    },
  },
});

const docsModule = defineModule({
  name: "Documents",
  imports: [storageModule],
  providers: [DocumentService],
  exports: [DocumentService],
});

const app = createApp(
  { name: "StorageExample", imports: [docsModule, storageModule] },
  { logger: createLogger() },
);

try {
  await app.init();
  await app.start();

  const docs = app.get(DocumentService);
  const storage = app.get(Storage);
  const manager = app.get(StorageManager);

  // 1. 通过作用域视图写入并读取 JSON
  const saved = await docs.saveDraft("acme", "reports/q1.json", {
    title: "Q1 Summary",
    revenue: 128_000,
  });
  console.log("saved metadata:", saved);

  const report = await storage.getJson<{ title: string; revenue: number }>(
    "tenants/acme/reports/q1.json",
  );
  console.log("loaded report:", report);

  // 2. 复制与移动
  await storage.copy("tenants/acme/reports/q1.json", "tenants/acme/reports/q1-backup.json");
  await storage.move("tenants/acme/reports/q1-backup.json", "tenants/acme/reports/q1-final.json");

  // 3. 分页遍历全部对象
  const allKeys: string[] = [];
  for await (const item of storage.listAll({ prefix: "tenants/acme/" })) {
    allKeys.push(item.key);
  }
  console.log("acme keys:", allKeys);

  // 4. 本地归档磁盘写入、Range 读取与自定义预签名 URL
  const archive = manager.disk("archive");
  await docs.archiveToLocal("logs/2026/app.log", "line1\nline2\nline3\n");
  console.log(
    "archive range [6..11):",
    await archive.getText("logs/2026/app.log", { range: { start: 6, end: 11 } }),
  );
  console.log(
    "archive presigned url:",
    await archive.presign("logs/2026/app.log", { method: "GET", expiresInSeconds: 300 }),
  );
} finally {
  try {
    await app.stop();
  } catch {
    // 若启动失败则跳过 stop
  }
  await app.close();
  await rm(tempRoot, { recursive: true, force: true });
}
