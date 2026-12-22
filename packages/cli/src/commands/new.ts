import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { CliScaffoldError } from "../errors.ts";
import { createColors, type CliIo } from "../io.ts";
import { parsePackageAndFolderName } from "../suggest.ts";
import { buildProjectFiles } from "../templates/project.ts";
import { type GeneratedFile, type ProjectTemplate } from "../templates/types.ts";

export type PackageManager = "bun" | "pnpm" | "npm" | "yarn";

export interface ScaffoldProjectOptions {
  readonly name: string;
  readonly directory?: string;
  readonly template?: ProjectTemplate;
  readonly transform?: boolean;
  readonly packageManager?: PackageManager;
  readonly skipInstall?: boolean;
  readonly skipGit?: boolean;
  readonly skipTests?: boolean;
  readonly dryRun?: boolean;
}

export interface ScaffoldProjectResult {
  readonly packageName: string;
  readonly targetDir: string;
  readonly files: readonly GeneratedFile[];
  readonly dryRun: boolean;
  readonly gitInitialized: boolean;
  readonly installed: boolean;
}

function isInsideGitRepo(startDir: string): boolean {
  let dir = resolve(startDir);
  while (true) {
    if (existsSync(join(dir, ".git"))) return true;
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

async function runProcess(cmd: readonly string[], cwd: string): Promise<number> {
  const proc = Bun.spawn([...cmd], {
    cwd,
    stdout: "inherit",
    stderr: "inherit",
    stdin: "inherit",
  });
  return proc.exited;
}

function installCommandFor(pm: PackageManager): readonly string[] {
  if (pm === "bun") return [process.execPath, "install"];
  const executable = process.platform === "win32" ? (Bun.which(pm) ?? pm) : pm;
  return [executable, "install"];
}

/** Scaffolds a new Sunx project directory, optionally runs `git init`, and installs dependencies. */
export async function scaffoldProject(
  options: ScaffoldProjectOptions,
  io: CliIo,
): Promise<ScaffoldProjectResult> {
  const { packageName, folderName } = parsePackageAndFolderName(options.name);
  const template: ProjectTemplate = options.template ?? "standard";
  const transform = options.transform ?? false;
  const packageManager: PackageManager = options.packageManager ?? "bun";
  const skipInstall = options.skipInstall ?? false;
  const skipGit = options.skipGit ?? false;
  const includeTests = !(options.skipTests ?? false);
  const dryRun = options.dryRun ?? false;

  const targetDir = resolve(io.cwd, options.directory ?? folderName);
  if (existsSync(targetDir)) {
    const entries = readdirSync(targetDir);
    if (entries.length > 0) {
      throw new CliScaffoldError(
        `Target directory "${targetDir}" already exists and is not empty.`,
      );
    }
  }

  const files = buildProjectFiles({
    packageName,
    template,
    transform,
    includeTests,
    packageManager,
  });
  const colors = createColors(io.env, "stdout");
  const displayDir = relative(io.cwd, targetDir) || ".";

  if (dryRun) {
    io.stdout(colors.cyan(`[dry-run] Would create ${files.length} files in ${displayDir}:`));
    for (const file of files) {
      io.stdout(`  ${colors.dim("+")} ${file.path}`);
    }
    return {
      packageName,
      targetDir,
      files,
      dryRun: true,
      gitInitialized: false,
      installed: false,
    };
  }

  mkdirSync(targetDir, { recursive: true });
  for (const file of files) {
    const fullPath = join(targetDir, file.path);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, file.content, "utf8");
  }
  io.stdout(colors.green(`Created ${files.length} files in ${displayDir}`));

  let gitInitialized = false;
  if (!skipGit && !isInsideGitRepo(targetDir)) {
    try {
      const code = await runProcess(["git", "init"], targetDir);
      if (code === 0) {
        gitInitialized = true;
      } else {
        io.stderr(colors.yellow(`Warning: git init exited with code ${code}; skipping git setup.`));
      }
    } catch {
      io.stderr(colors.yellow("Warning: git executable not found; skipping git init."));
    }
  }

  let installed = false;
  if (!skipInstall) {
    const cmd = installCommandFor(packageManager);
    io.stdout(colors.dim(`Installing dependencies with ${packageManager}...`));
    try {
      const code = await runProcess(cmd, targetDir);
      if (code === 0) {
        installed = true;
      } else {
        io.stderr(
          colors.yellow(
            `Warning: ${packageManager} install exited with code ${code}. Files were kept; run "${packageManager} install" inside ${displayDir}.`,
          ),
        );
      }
    } catch {
      io.stderr(
        colors.yellow(
          `Warning: failed to run ${packageManager}. Files were kept; run "${packageManager} install" inside ${displayDir}.`,
        ),
      );
    }
  }

  const runCmd = packageManager === "npm" ? "npm run" : `${packageManager} run`;
  io.stdout("");
  io.stdout(colors.bold("Next steps:"));
  if (displayDir !== ".") {
    io.stdout(`  cd ${displayDir}`);
  }
  if (!installed) {
    io.stdout(`  ${packageManager} install`);
  }
  io.stdout(`  ${runCmd} dev`);
  if (includeTests) {
    io.stdout(`  ${packageManager === "bun" ? "bun test" : `${runCmd} test`}`);
  }

  return {
    packageName,
    targetDir,
    files,
    dryRun: false,
    gitInitialized,
    installed,
  };
}
