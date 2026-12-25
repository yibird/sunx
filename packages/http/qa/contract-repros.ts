// Independent checks, intentionally outside the package suite. Run with bun test ./qa/contract-repros.ts.
import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  CookieJar,
  defineController,
  HttpFactory,
  HttpModule,
  HttpStatus,
  type HttpMiddleware,
} from "../index.ts";

const root = join(import.meta.dir, "..");
const local = { hostname: "127.0.0.1", port: 0 };

async function read(response: Response) {
  return [response.status, await response.text()];
}

test("HTTP-01: 205 Reset Content agrees with native HTTP delivery (RFC 9110 §15.3.6)", async () => {
  const Reset = defineController("/reset", (r) => {
    r.get("/", { status: HttpStatus.RESET_CONTENT }, () => "ok");
  });
  await using app = await HttpFactory.create(
    {
      imports: [HttpModule.forRoot({ server: local })],
      providers: [Reset],
    },
    { logger: false },
  );
  const server = await app.listen(0);
  const native = Bun.serve({ ...local, fetch: () => new Response("ok", { status: 205 }) });
  try {
    const tcp = (base: string | URL) =>
      fetch(new URL("/reset", base), { signal: AbortSignal.timeout(2000) });
    const observed = {
      native: await read(await tcp(native.url)),
      tcp: await read(await tcp(server.url!)),
      inject: await read(await app.inject("/reset")),
      inProcess: await read(await server.fetch("/reset")),
    };
    expect(observed).toEqual({
      native: [205, ""],
      tcp: [205, ""],
      inject: [205, ""],
      inProcess: [205, ""],
    });
  } finally {
    await native.stop(true);
  }
});

test("TYPE-01: next is Promise-only in normal mode and permits direct responses in sync mode", async () => {
  const outputs: { sync: boolean; isPromise: boolean; isResponse: boolean }[] = [];
  for (const sync of [false, true]) {
    const mw: HttpMiddleware<boolean> = {
      sync,
      handle(_ctx, next) {
        const output = next();
        // @ts-expect-error A dynamic flag does not guarantee a Promise.
        const promiseOnly: Promise<Response> = output;
        void promiseOnly;
        outputs.push({
          sync,
          isPromise: output instanceof Promise,
          isResponse: output instanceof Response,
        });
        return output;
      },
    };
    const Home = defineController("/", (r) => {
      r.get("/", () => "ok");
    });
    await using app = await HttpFactory.create(
      { providers: [Home], imports: [HttpModule.forRoot({ server: local, middleware: [mw] })] },
      { logger: false },
    );
    const server = await app.listen(0);
    expect(await read(await app.inject("/"))).toEqual([200, "ok"]);
    expect(await read(await fetch(server.url!, { signal: AbortSignal.timeout(2000) }))).toEqual([
      200,
      "ok",
    ]);
  }
  expect(outputs).toEqual(
    [false, false, true, true].map((sync) => ({ sync, isPromise: !sync, isResponse: sync })),
  );
});

test("DOC-01: the HTTP README quick start typechecks against the local public entry", () =>
  checkExample("## 快速开始"));

test("DOC-05: the README status map typechecks and delivers 200, 201 and 202", () =>
  checkExample("### 从函数式路由到状态映射", [
    '200 {"count":42}',
    '201 {"created":"42"}',
    '202 {"job":"42"}',
  ]));

async function checkExample(heading: string, expected?: string[]) {
  const readme = await Bun.file(join(root, "README.md")).text();
  const snippet = readme.split(heading)[1]?.split("```ts")[1]?.split("```")[0];
  if (!snippet) throw new Error(`TypeScript block not found: ${heading}`);
  const file = join(import.meta.dir, `readme-${crypto.randomUUID()}.ts`);
  try {
    await Bun.write(file, snippet.replace('from "@sunxjs/http"', 'from "../index.ts"'));
    const child = Bun.spawn([process.execPath, "check", "--no-script", "--no-pretty", file], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 5000,
    });
    const [out, err, code] = await Promise.all([
      child.stdout.text(),
      child.stderr.text(),
      child.exited,
    ]);
    expect(code, out + err).toBe(0);
    // Only run the zero-port example. The quick start binds a port and installs signal handlers.
    if (expected) {
      const run = Bun.spawn([process.execPath, file], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
        timeout: 5000,
      });
      const [stdout, stderr, exit] = await Promise.all([
        run.stdout.text(),
        run.stderr.text(),
        run.exited,
      ]);
      expect(exit, stderr).toBe(0);
      expect(stdout.trim().split(/\r?\n/)).toEqual(expected);
    }
  } finally {
    await Bun.file(file).delete();
  }
}

test("DOC-02: CookieJar.apply identity agrees with the compatibility guide", async () => {
  const guide = await Bun.file(join(root, "COMPATIBILITY.md")).text();
  const promisesCopy = guide.includes("不修改传入的响应");
  const original = new Response("ok");
  const jar = new CookieJar(new Request("http://localhost/") as Bun.BunRequest);
  const applied = jar.set("theme", "light").apply(original);
  expect(applied.headers.getSetCookie()).toHaveLength(1);
  expect({
    same: applied === original,
    originalCookies: original.headers.getSetCookie().length,
  }).toEqual(
    promisesCopy ? { same: false, originalCookies: 0 } : { same: true, originalCookies: 1 },
  );
});

test("DOC-03: README coverage preload description agrees with the actual package script", async () => {
  const readme = await Bun.file(join(root, "README.md")).text();
  const pkg = await Bun.file(join(root, "package.json")).json();
  expect(pkg.scripts["test:coverage"].includes("--preload")).toBe(
    !readme.includes("覆盖率不加载 preload"),
  );
});

test("DOC-04: README counts the same official middleware packages as the workspace", async () => {
  const readme = await Bun.file(join(root, "README.md")).text();
  const packages = new Bun.Glob("*/package.json").scanSync({
    cwd: join(root, "../../middlewares"),
  });
  const count = [...packages].length;
  expect(Number(/官方 (\d+) 个 HTTP 中间件/.exec(readme)?.[1])).toBe(count);
});
