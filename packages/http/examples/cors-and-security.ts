import { defineModule } from "@sunx/core";
import {
  bodyLimit,
  Controller,
  cors,
  csrf,
  etag,
  Get,
  healthCheck,
  HttpFactory,
  HttpModule,
  Post,
  rateLimit,
  securityHeaders,
  UseMiddleware,
  type HttpContext,
} from "@sunx/http";

@Controller("/api")
class ApiController {
  @Get("/profile")
  profile() {
    return { user: "Ada", role: "admin" };
  }

  @Post("/notes")
  @UseMiddleware(bodyLimit({ maxBytes: 4096 }))
  async createNote(ctx: HttpContext) {
    const body = await ctx.req.json();
    return { saved: true, body };
  }
}

const feature = defineModule({
  name: "Api",
  providers: [ApiController],
});

const http = HttpModule.forRoot({
  middleware: [
    cors({
      origin: ["http://localhost:5173", /^https:\/\/.*\.example\.com$/],
      credentials: true,
      exposedHeaders: ["ETag"],
      maxAge: 600,
    }),
    csrf({
      trustedOrigins: ["http://localhost:5173"],
      doubleSubmit: true,
    }),
    securityHeaders({ hsts: false }),
    rateLimit({ limit: 60, windowMs: 60_000 }),
    etag(),
    healthCheck({ checks: { app: () => true } }),
  ],
  server: { port: Number(process.env.PORT ?? 3000) },
});

const app = await HttpFactory.create(
  defineModule({ name: "CorsSecurityDemo", imports: [feature, http] }),
);
app.enableShutdownHooks();
const server = await app.listen();
console.log(`CORS + Security example listening on ${server.url}`);
