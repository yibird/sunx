import { defineModule, Injectable } from "@sunxjs/core";
import { Controller, HttpFactory, HttpModule, Post, type HttpContext } from "@sunxjs/http";
import { IdempotencyMiddleware, IdempotencyModule, Idempotent } from "@sunxjs/idempotency";

@Controller("/payments")
@Injectable()
export class PaymentsController {
  charges = 0;

  @Post("/charge")
  @Idempotent({ ttl: 60_000 })
  async charge(ctx: HttpContext) {
    const body = (await ctx.req.json()) as { amount: number };
    this.charges++;
    return { chargeId: `chg-${this.charges}`, amount: body.amount };
  }
}

export function createIdempotencyApp() {
  return HttpFactory.create(
    defineModule({
      name: "IdempotencyDemo",
      imports: [
        IdempotencyModule.forRoot({ global: true }),
        HttpModule.forRoot({
          logRoutes: false,
          banner: false,
          session: false,
          middleware: [IdempotencyMiddleware],
        }),
      ],
      providers: [PaymentsController],
    }),
    { logger: false },
  );
}

if (import.meta.main) {
  await using app = await createIdempotencyApp();
  await app.bootstrap();
  const r1 = await app.inject({
    method: "POST",
    path: "/payments/charge",
    headers: { "idempotency-key": "k-1" },
    json: { amount: 99 },
  });
  const r2 = await app.inject({
    method: "POST",
    path: "/payments/charge",
    headers: { "idempotency-key": "k-1" },
    json: { amount: 99 },
  });
  console.log(await r1.json(), await r2.json());
}
