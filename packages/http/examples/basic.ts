import { createLogger, defineModule } from "@sunxjs/core";
import { Controller, Get, HttpFactory, HttpModule, Post, type Input } from "@sunxjs/http";

@Controller("/")
class HelloController {
  @Get("/")
  index() {
    return { ok: true, message: "Hello from Sunx" };
  }

  @Get("/hello/:name")
  hello(input: Input<{}, "/hello/:name">) {
    return { hello: input.params.name };
  }

  @Post("/echo")
  async echo(input: Input) {
    return { echo: await input.req.json() };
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
