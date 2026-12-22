export type ProjectTemplate = "standard" | "minimal";

export interface GeneratedFile {
  readonly path: string;
  readonly content: string;
}

export interface ProjectTemplateOptions {
  readonly packageName: string;
  readonly template: ProjectTemplate;
  readonly transform: boolean;
  readonly includeTests: boolean;
  readonly packageManager: "bun" | "pnpm" | "npm" | "yarn";
}
