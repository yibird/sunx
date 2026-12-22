import type { GeneratedFile } from "./types.ts";

export function renderMinimalAppFiles(transform: boolean): GeneratedFile[] {
  const appModule = [
    "import { defineModule" + (transform ? "" : ", Injectable") + ' } from "@sunxjs/core";',
    'import { Controller, Get, HttpModule } from "@sunxjs/http";',
    "",
    ...(transform ? [] : ["@Injectable()"]),
    '@Controller("/")',
    "export class AppController {",
    '  @Get("/")',
    "  hello() {",
    '    return { message: "Hello from Sunx!" };',
    "  }",
    "}",
    "",
    "export const RootModule = defineModule({",
    '  name: "RootModule",',
    "  imports: [HttpModule.forRoot()],",
    "  providers: [AppController],",
    "});",
    "",
  ].join("\n");

  const appFile = [
    'import { createLogger, type Logger } from "@sunxjs/core";',
    'import { HttpFactory, type HttpApp } from "@sunxjs/http";',
    'import { RootModule } from "./app.module.ts";',
    "",
    "export async function buildApp(logger: Logger = createLogger()): Promise<HttpApp> {",
    "  return HttpFactory.create(RootModule, { logger });",
    "}",
    "",
  ].join("\n");

  const mainFile = [
    'import { LOGGER } from "@sunxjs/core";',
    'import { buildApp } from "./app.ts";',
    "",
    "const app = await buildApp();",
    "app.enableShutdownHooks();",
    "",
    "const port = Number(process.env.BUN_PORT ?? process.env.PORT ?? 3000);",
    "const server = await app.listen(port);",
    'app.get(LOGGER).info("Application is running", {',
    '  event: "app.listening",',
    "  url: server.url?.toString(),",
    "});",
    "",
  ].join("\n");

  return [
    { path: "src/app.module.ts", content: appModule },
    { path: "src/app.ts", content: appFile },
    { path: "src/main.ts", content: mainFile },
  ];
}

export function renderMinimalTest(): GeneratedFile {
  return {
    path: "test/app.e2e.test.ts",
    content: [
      'import { afterAll, beforeAll, describe, expect, test } from "bun:test";',
      'import { createLogger } from "@sunxjs/core";',
      'import type { HttpApp } from "@sunxjs/http";',
      'import { buildApp } from "../src/app.ts";',
      "",
      'describe("Minimal app e2e", () => {',
      "  let app: HttpApp;",
      "",
      "  beforeAll(async () => {",
      '    app = await buildApp(createLogger({ level: "silent" }));',
      "  });",
      "",
      "  afterAll(async () => {",
      "    await app.close();",
      "  });",
      "",
      '  test("GET / returns greeting", async () => {',
      '    const res = await app.inject("/");',
      "    expect(res.status).toBe(200);",
      '    expect(await res.json()).toEqual({ message: "Hello from Sunx!" });',
      "  });",
      "});",
      "",
    ].join("\n"),
  };
}
