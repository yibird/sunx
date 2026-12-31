import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, defineModule, Injectable } from "@sunxjs/core";
import {
  defineContract,
  field,
  model,
  sqlite3_38,
  sqliteDriver,
  type,
} from "@prisma/orm-sqlite/contract-builder";
import type sqlite from "@prisma/orm-sqlite/runtime";
import { InjectPrisma, PrismaModule } from "@sunxjs/prisma";

export const userContract = defineContract({
  requiredCapabilities: [...sqlite3_38, ...sqliteDriver],
  models: {
    User: model("User", {
      fields: {
        id: field.column(type.Int()).id(),
        name: field.column(type.Text()),
      },
    }),
  },
});

export function createPrismaApp() {
  const dir = mkdtempSync(join(tmpdir(), "sunx-ex-prisma-"));
  const dbPath = join(dir, "app.db");
  const boot = new Database(dbPath);
  boot.exec("CREATE TABLE user (id INTEGER PRIMARY KEY, name TEXT NOT NULL)");
  boot.close();

  @Injectable()
  class UserRepo {
    @InjectPrisma()
    db!: ReturnType<typeof sqlite<typeof userContract>>;

    create(id: number, name: string) {
      return this.db.orm.User.create({ id, name });
    }
    findById(id: number) {
      return this.db.orm.User.where({ id }).first();
    }
  }

  return {
    dir,
    UserRepo,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
    app: createApp(
      defineModule({
        name: "PrismaDemo",
        imports: [
          PrismaModule.forRoot({
            target: "sqlite",
            contract: userContract,
            path: dbPath,
            verifyConnection: true,
          }),
        ],
        providers: [UserRepo],
      }),
    ),
  };
}

if (import.meta.main) {
  const ctx = createPrismaApp();
  await ctx.app.init();
  const repo = ctx.app.get(ctx.UserRepo);
  await repo.create(1, "Ada");
  console.log("User:", await repo.findById(1));
  await ctx.app.close();
  ctx.cleanup();
}
