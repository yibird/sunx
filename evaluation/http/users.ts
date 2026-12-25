import { AuthModule, defineAuth } from "@sunxjs/auth";
import { createHttpAuth, HttpAuthModule } from "@sunxjs/auth/http";
import {
  createStateKey,
  defineController,
  ErrorFilter,
  HttpError,
  HttpFactory,
  HttpModule,
  type HttpContext,
  type HttpMiddlewareFn,
} from "@sunxjs/http";
import { cors } from "@sunxjs/http-cors";
import { rateLimit } from "@sunxjs/http-rate-limit";
import { ApiResponse, OpenApiModule } from "@sunxjs/openapi";
import { z } from "zod";

const credentials = z.object({ email: z.email(), password: z.string().min(12).max(128) });
const profile = z.object({ name: z.string().trim().min(1).max(64), locale: z.enum(["en", "zh"]) });
const output = z.object({ data: profile.extend({ id: z.string(), email: z.email() }) });
// ApiError 改写了默认错误体；只在声明输入校验的操作上覆盖自动生成的 400。
const errorResponse = (status: number) =>
  ApiResponse(status, {
    schema: z.object({ error: z.object({ status: z.literal(status), message: z.string() }) }),
  });
const badRequest = errorResponse(400);
const noteDownload = ApiResponse(200, {
  description: "Note attachment (note.txt)",
  contentType: "text/plain",
  schema: { type: "string", format: "binary" },
});
type User = z.output<typeof output>["data"] & { hash: string; note?: File };
const view = ({ id, email, name, locale }: User) => ({ id, email, name, locale });
const realm = defineAuth({ realm: "directory", roles: ["member", "admin"] as const });
const guard = createHttpAuth(realm);
const current = createStateKey<User>("directory.user");
function requireUser(ctx: Pick<HttpContext, "get">): User {
  const user = ctx.get(current);
  if (!user) throw new HttpError(401, "Authentication required");
  return user;
}
const trace = createStateKey<string>("directory.trace");
export type Entry = { method: string; path: string; id: string | undefined; status: number | null };

class ApiError extends ErrorFilter {
  static readonly inject = [];
  override async handleError(err: unknown, ctx: HttpContext) {
    if (err instanceof Response) return err;
    const failure = err instanceof HttpError && err.expose ? err : undefined;
    const result = failure ?? (await super.handleError(err, ctx));
    const { status } = result;
    const headers = result instanceof HttpError ? result.toHeaders() : result.headers;
    const message =
      result instanceof HttpError
        ? result.message
        : ((await result.json()) as { message: string }).message;
    const id = ctx.get(trace);
    if (id) headers.set("x-request-id", id);
    headers.delete("content-length");
    return ctx.json({ error: { status, message } }, { status, headers });
  }
}

export async function createUsers(log: (entry: Entry) => void, adminHash?: string) {
  const users = new Map<string, User>();
  if (adminHash)
    users.set("admin", {
      id: "admin",
      email: "ops@example.org",
      hash: adminHash,
      name: "Ops",
      locale: "en",
    });
  const service = AuthModule.forRealm(realm, {
    mode: "jwt",
    ttl: 300_000,
    jwt: { secret: crypto.getRandomValues(new Uint8Array(32)), issuer: "directory" },
    resolveRoles: async (id) => (id === "admin" ? ["admin"] : ["member"]),
  });
  const attachRequestId: HttpMiddlewareFn = async (ctx, next) => {
    const id = crypto.randomUUID();
    ctx.set(trace, id);
    const res = await next();
    res.headers.set("x-request-id", id);
    return res;
  };
  const account: HttpMiddlewareFn = (ctx, next) => {
    const user = users.get(guard.requireSession(ctx).subjectId);
    if (!user) throw new HttpError(404, "Account not found");
    ctx.set(current, user);
    return next();
  };
  const Public = defineController({ path: "/auth", inject: [realm.token] }, (r, auth) => {
    const byEmail = (email: string) => [...users.values()].find((user) => user.email === email);
    r.post(
      "/register",
      {
        body: credentials.extend(profile.shape),
        response: output,
        responseMode: "validate",
        decorators: [badRequest, errorResponse(409)],
      },
      async ({ body }) => {
        const { password, ...fields } = body;
        const hash = await Bun.password.hash(password);
        if (byEmail(fields.email)) throw new HttpError(409, "Already registered");
        const user = { ...fields, id: crypto.randomUUID(), hash };
        users.set(user.id, user);
        return { data: view(user) };
      },
    );
    r.post(
      "/login",
      { body: credentials, status: 200, decorators: [badRequest, errorResponse(401)] },
      async (ctx) => {
        const user = byEmail(ctx.body.email);
        if (!user || !(await Bun.password.verify(ctx.body.password, user.hash)))
          throw new HttpError(401, "Login failed");
        const { token } = await auth.login(user.id);
        ctx.cookies.set("locale", user.locale, { path: "/", sameSite: "lax" });
        return { data: { token } };
      },
    );
  });
  const Users = defineController(
    {
      path: "/users",
      middleware: [account],
      decorators: [guard.RequireAuth(), errorResponse(401), errorResponse(404)],
    },
    (r) => {
      r.get("/me", { response: output, responseMode: "validate" }, (ctx) => ({
        data: view(requireUser(ctx)),
      }));
      r.get(
        "/",
        {
          decorators: [guard.RequireRoles("admin"), badRequest, errorResponse(403)],
          query: z.object({ limit: z.coerce.number().int().min(1).max(10) }),
        },
        (ctx) => ({ data: [...users.values()].slice(0, ctx.query.limit).map(view) }),
      );
      const own: HttpMiddlewareFn = (ctx, next) => {
        if (ctx.params.id !== requireUser(ctx).id) throw new HttpError(403, "Owner required");
        return next();
      };
      const update = { middleware: [own], decorators: [badRequest, errorResponse(403)] };
      r.put("/:id", { ...update, body: profile }, (ctx) => ({
        data: view(Object.assign(requireUser(ctx), ctx.body)),
      }));
      r.patch("/:id", { ...update, body: profile.partial() }, (ctx) => ({
        data: view(Object.assign(requireUser(ctx), ctx.body)),
      }));
      r.delete({ path: "/:id", middleware: [own], decorators: [errorResponse(403)] }, (ctx) => ({
        data: { deleted: users.delete(ctx.params.id) },
      }));
      r.post(
        "/note",
        {
          body: z.object({ note: z.file() }),
          decorators: [badRequest, errorResponse(413), errorResponse(415)],
          limits: { maxFiles: 1, allowedMimeTypes: ["text/plain"], maxFileSize: 1024 },
        },
        (ctx) => {
          requireUser(ctx).note = ctx.body.note;
          return { data: { bytes: ctx.body.note.size } };
        },
      );
      r.get("/note", { decorators: [noteDownload] }, (ctx) => {
        const file = requireUser(ctx).note;
        if (!file) throw new HttpError(404, "No note");
        return new Response(file, {
          headers: { "content-disposition": "attachment; filename=note.txt" },
        });
      });
      r.get("/preferences", (ctx) => ({
        data: {
          locale: ctx.cookies.get("locale"),
          client: ctx.headers.get("x-client"),
          id: ctx.get(trace),
        },
      }));
    },
  );
  return HttpFactory.create(
    {
      providers: [Public, Users, ApiError],
      imports: [
        service,
        HttpAuthModule.forRealm(realm, { imports: [service], ...guard.options }),
        HttpModule.forRoot({
          server: { hostname: "127.0.0.1", port: 0 },
          onError: ApiError,
          onSettled: ({ method, path, requestId, status }) =>
            log({ method, path, id: requestId, status }),
          middleware: [
            attachRequestId,
            cors({ origin: "https://example.org" }),
            rateLimit({ limit: 40, window: 60_000, skip: (ctx) => !ctx.path.startsWith("/auth/") }),
            // 显式放在限流后、控制器 account 前；同一 token 不会再自动挂载。
            // 省略它时，HttpAuthModule 默认在显式全局中间件之后自动挂载（order: 100）。
            guard.middlewareToken,
          ],
        }),
        OpenApiModule.forRoot({ title: "Directory", version: "1.0.0" }),
      ],
    },
    { logger: false },
  );
}

if (import.meta.main) {
  const app = await createUsers((entry) => console.log(JSON.stringify(entry)));
  app.enableShutdownHooks();
  console.log((await app.listen()).url);
}
