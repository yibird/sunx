import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, defineModule } from "@sunxjs/core";
import {
  LocalStorageDriver,
  MemoryStorageDriver,
  StorageManager,
  StorageModule,
} from "@sunxjs/storage";

export function createStorageApp() {
  const dir = mkdtempSync(join(tmpdir(), "sunx-ex-storage-"));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
    app: createApp(
      defineModule({
        name: "StorageDemo",
        imports: [
          StorageModule.forRoot({
            default: "local",
            disks: {
              local: { driver: new LocalStorageDriver({ root: dir }) },
              mem: { driver: new MemoryStorageDriver() },
            },
          }),
        ],
      }),
    ),
  };
}

if (import.meta.main) {
  const ctx = createStorageApp();
  await ctx.app.init();
  const mgr = ctx.app.get(StorageManager);
  await mgr.disk("local").put("notes/hello.txt", "hello sunx");
  console.log("Read:", await mgr.disk("local").getText("notes/hello.txt"));
  await ctx.app.close();
  ctx.cleanup();
}
