import { createLogger, createToken, defineModule, Injectable } from "@sunxjs/core";
import { Controller, HttpFactory, HttpModule, Post, type HttpContext } from "@sunxjs/http";
import {
  IdempotencyMiddleware,
  IdempotencyModule,
  Idempotent,
  RedisIdempotencyStore,
  type RedisIdempotencyClient,
} from "../index.ts";
import { createFakeRedisClient } from "../src/testing/contracts.ts";

// 演示复用应用容器中已有的 Redis 连接（真实环境传入 `new Bun.RedisClient(process.env.REDIS_URL)`）
const SHARED_REDIS = createToken<RedisIdempotencyClient>("app:redis");

const redisModule = defineModule({
  name: "RedisModule",
  providers: [
    {
      provide: SHARED_REDIS,
      useValue: createFakeRedisClient(),
    },
  ],
  exports: [SHARED_REDIS],
});

let seq = 0;

@Injectable()
@Controller("/payments")
class PaymentsController {
  // 默认读取 Idempotency-Key 请求头，自动做请求指纹校验与 2xx 响应重放
  @Post("/")
  @Idempotent({ ttlMs: 24 * 60 * 60 * 1000 })
  create(ctx: HttpContext) {
    seq += 1;
    return { paymentId: `pay_${seq}`, path: ctx.path };
  }

  // 自定义 key：结合路径参数与用户身份，适合由业务字段构造幂等键
  @Post("/:orderId/capture")
  @Idempotent({
    key: (ctx) => {
      const userId = ctx.headers.get("x-user-id");
      return userId ? `${ctx.params.orderId}:${userId}` : undefined;
    },
    keyPrefix: "capture",
    onConflict: "wait",
  })
  capture(ctx: HttpContext<{ orderId: string }>) {
    seq += 1;
    return { captured: true, orderId: ctx.params.orderId, seq };
  }
}

const paymentsModule = defineModule({
  name: "PaymentsModule",
  providers: [PaymentsController],
});

const idempotencyModule = IdempotencyModule.forRootAsync({
  imports: [redisModule],
  inject: [SHARED_REDIS],
  useFactory: (redis) => ({
    store: new RedisIdempotencyStore({ client: redis, keyPrefix: "demo:idempotency" }),
  }),
});

const httpModule = HttpModule.forRoot({
  imports: [idempotencyModule],
  middleware: [IdempotencyMiddleware],
  server: { port: 0 },
});

const app = await HttpFactory.create(
  defineModule({
    name: "DemoApp",
    imports: [redisModule, paymentsModule, idempotencyModule, httpModule],
  }),
  { logger: createLogger() },
);

const server = await app.listen(0);
const base = server.url!.replace(/\/$/, "");

try {
  const first = await fetch(`${base}/payments`, {
    method: "POST",
    headers: { "Idempotency-Key": "order-1001" },
  });
  const second = await fetch(`${base}/payments`, {
    method: "POST",
    headers: { "Idempotency-Key": "order-1001" },
  });

  console.log("First response:", first.status, await first.json());
  console.log(
    "Replayed response:",
    second.status,
    second.headers.get("idempotency-replayed"),
    await second.json(),
  );
} finally {
  await server.close();
}
