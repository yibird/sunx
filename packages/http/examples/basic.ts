import { createLogger, defineModule } from "@sunxjs/core";
import { Controller, Get, HttpFactory, HttpModule, Post, type RouteContext } from "@sunxjs/http";

@Controller("/")
class HelloController {
  @Get("/")
  index() {
    return { ok: true, message: "Hello from Sunx" };
  }

  @Get("/hello/:name")
  hello(ctx: RouteContext<"/hello/:name">) {
    return { hello: ctx.params.name };
  }

  @Post("/echo")
  async echo(ctx: RouteContext) {
    return { echo: await ctx.req.json() };
  }
}

const feature = defineModule({
  // name 可选，仅用于日志/诊断。
  providers: [HelloController],
});

const http = HttpModule.forRoot({
  server: { port: Number(process.env.PORT ?? 3000) },
});

const root = defineModule({
  name: "Root",
  imports: [feature, http],
});

// 创建并初始化应用，然后显式开始监听。
const app = await HttpFactory.create(root, {
  logger: createLogger(),
  shutdownHooks: true, // SIGINT/SIGTERM 时优雅关闭
});
const server = await app.listen();

console.log(`listening on ${server.url}`);
console.log(`try: ${server.url}hello/Ada`);
