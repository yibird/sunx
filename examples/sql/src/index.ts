import { createApp, defineModule } from "@sunxjs/core";
import { sanitizeSql, Sql, SqlModule } from "@sunxjs/sql";

export function createSqlApp() {
  const seen: string[] = [];
  return {
    seen,
    app: createApp(
      defineModule({
        name: "SqlDemo",
        imports: [
          SqlModule.forRoot({
            adapter: "sqlite",
            filename: ":memory:",
            global: true,
            observer: {
              onOperation(obs) {
                if (obs.statement) seen.push(obs.statement);
              },
            },
          }),
        ],
      }),
    ),
  };
}

export { sanitizeSql };

if (import.meta.main) {
  const { app, seen } = createSqlApp();
  await app.init();
  const sql = app.get(Sql);
  const rows = await sql`SELECT 1 + 1 AS total`;
  console.log("Rows:", rows, "observed:", seen);
  await app.close();
}
