import { defineModule } from "@sunxjs/core";
import { defineController, HttpModule } from "@sunxjs/http";
import { runCli, type CliIo } from "@sunxjs/cli";

const DemoCtrl = defineController({ name: "CliDemoCtrl", path: "/api" }, (r) => {
  r.get("/ping", { static: true }, () => ({ ok: true }));
});

export const AppModule = defineModule({
  name: "CliDemoApp",
  imports: [HttpModule.forRoot({ logRoutes: false, banner: false, session: false })],
  providers: [DemoCtrl],
});

export async function invokeCli(args: readonly string[], cwd = process.cwd()) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    cwd,
    env: { NO_COLOR: "1" },
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
  };
  const code = await runCli(args, io);
  return { code, stdout: out.join("\n"), stderr: err.join("\n") };
}

if (import.meta.main) {
  const res = await invokeCli(["add", "--list"]);
  console.log(res.stdout);
}
