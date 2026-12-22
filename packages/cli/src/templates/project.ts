import type { GeneratedFile, ProjectTemplateOptions } from "./types.ts";
import {
  renderPackageJson,
  renderTsconfig,
  renderBunfig,
  renderSunxConfig,
  renderGitignore,
  renderReadme,
} from "./config.ts";
import {
  renderStandardGreetingFiles,
  renderStandardAppFiles,
  renderStandardTest,
} from "./standard.ts";
import { renderMinimalAppFiles, renderMinimalTest } from "./minimal.ts";

/** Builds the complete file list for a new Sunx project (`standard` or `minimal`). */
export function buildProjectFiles(options: ProjectTemplateOptions): readonly GeneratedFile[] {
  const files: GeneratedFile[] = [
    { path: "package.json", content: renderPackageJson(options) },
    { path: "tsconfig.json", content: renderTsconfig() },
    { path: "bunfig.toml", content: renderBunfig(options.transform) },
    { path: "sunx.config.ts", content: renderSunxConfig(options.transform) },
    { path: ".gitignore", content: renderGitignore() },
    { path: "README.md", content: renderReadme(options) },
  ];

  if (options.template === "minimal") {
    files.push(...renderMinimalAppFiles(options.transform));
    if (options.includeTests) files.push(renderMinimalTest());
  } else {
    files.push(...renderStandardGreetingFiles(options.transform));
    files.push(...renderStandardAppFiles());
    if (options.includeTests) files.push(renderStandardTest());
  }

  return files;
}
