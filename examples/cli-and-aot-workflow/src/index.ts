import { runCli, type CliIo } from "@sunxjs/cli";
import { createTransformPlugin } from "@sunxjs/transform";

export async function runSunxCli(args: readonly string[], cwd: string) {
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

export async function bundleWithTransform(entrypoint: string, outdir: string) {
  return Bun.build({
    entrypoints: [entrypoint],
    outdir,
    target: "bun",
    plugins: [createTransformPlugin()],
  });
}

if (import.meta.main) {
  const res = await runSunxCli(["--version"], process.cwd());
  console.log("Sunx CLI version:", res.stdout);
}
