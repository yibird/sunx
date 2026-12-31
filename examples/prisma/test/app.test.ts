import { expect, test } from "bun:test";
import { prismaCheck } from "@sunxjs/prisma";
import { createPrismaApp } from "../src/index.ts";

test("prisma 8 sqlite module initializes, checks health, and runs typed CRUD", async () => {
  const ctx = createPrismaApp();
  await ctx.app.init();
  try {
    const repo = ctx.app.get(ctx.UserRepo);
    await repo.create(1, "Ada");
    expect(await repo.findById(1)).toMatchObject({ id: 1, name: "Ada" });
    const check = prismaCheck(repo.db);
    await expect(check()).resolves.toBeUndefined();
  } finally {
    await ctx.app.close();
    ctx.cleanup();
  }
});
