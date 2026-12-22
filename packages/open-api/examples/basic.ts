import { createLogger, defineModule, Injectable } from "@sunxjs/core";
import { Controller, Get, HttpFactory, HttpModule, type RouteContext } from "@sunxjs/http";
import { OpenApiExplorer, OpenApiModule } from "@sunxjs/openapi";

interface User {
  readonly id: string;
  readonly name: string;
}

@Injectable()
@Controller("/users")
class UsersController {
  readonly #users: User[] = [
    { id: "1", name: "Ada" },
    { id: "2", name: "Grace" },
  ];

  @Get("/")
  list(): User[] {
    return this.#users;
  }

  @Get("/:id")
  find(ctx: RouteContext<"/:id">): User | undefined {
    return this.#users.find((user) => user.id === ctx.params.id);
  }
}

const usersModule = defineModule({
  name: "Users",
  providers: [UsersController],
});

const businessModules = [usersModule] as const;

const openApi = OpenApiModule.forRoot({
  title: "Sunx Example API",
  version: "1.0.0",
  description: "由 Sunx 路由生成的 OpenAPI 文档",
  modules: businessModules,
});

const http = HttpModule.forRoot({
  // 默认自动发现所有 @Controller，包括 OpenApiModule 中的文档 Controller。
  server: { port: Number(process.env.PORT ?? 3000) },
});

const root = defineModule({
  name: "Root",
  imports: [usersModule, http, openApi],
});

const app = await HttpFactory.create(root, {
  logger: createLogger(),
  shutdownHooks: true,
});
const server = await app.listen();
const explorer = app.get(OpenApiExplorer);
console.log(`API: ${server.url}users`);
console.log(`OpenAPI JSON: ${server.url}openapi.json`);
console.log(`warnings: ${explorer.warnings.length === 0 ? "none" : explorer.warnings.join("; ")}`);
