import { expect, test } from "bun:test";
import { createTypeOrmApp } from "../src/index.ts";

test("typeorm works with TC39 Stage 3 entity decorators, bun:sqlite driver, and @Transactional()", async () => {
  const { app, NotesService } = createTypeOrmApp();
  await app.init();
  try {
    const svc = app.get(NotesService);
    await svc.add("Saved");
    await expect(svc.add("RolledBack", true)).rejects.toThrow("tx-rollback");
    const rows = await svc.list();
    expect(rows.map((r) => r.title)).toEqual(["Saved"]);
  } finally {
    await app.close();
  }
});
