import { expect, test } from "bun:test";
import { createOrderApp, OrderAudit, OrderService, REQUEST_ID, TaxService } from "../src/index.ts";

test("core DI, @Global, scoped disposal, transient, EventBus, config, and graph work end-to-end", async () => {
  OrderAudit.counter = 0;
  OrderAudit.disposed = 0;
  const { app, envCfg } = createOrderApp();
  expect(envCfg).toEqual({ port: 4100, name: "sunx-core-demo" });

  await app.init();
  await app.start();

  const received: { orderId: string; total: number }[] = [];
  app.events.on("order.created", (e) => {
    received.push(e);
  });

  const orders = app.get(OrderService);
  expect(app.get(TaxService).initialized).toBe(true);
  expect(orders.ready).toBe(true);
  expect(orders.quote(100)).toEqual({ subtotal: 100, total: 106, currency: "CNY" });

  const scope = app.createScope("request");
  const a1 = await scope.resolve(OrderAudit);
  const a2 = await scope.resolve(OrderAudit);
  expect(a1).toBe(a2);
  const t1 = await scope.resolve(REQUEST_ID);
  const t2 = await scope.resolve(REQUEST_ID);
  expect(t1).not.toBe(t2);
  await scope.dispose();
  expect(OrderAudit.counter).toBe(1);
  expect(OrderAudit.disposed).toBe(1);

  app.events.emit("order.created", { orderId: "ord-1", total: 106 });
  expect(received).toEqual([{ orderId: "ord-1", total: 106 }]);

  const graph = app.graph();
  expect(graph.modules.some((m) => m.name === "OrdersModule")).toBe(true);
  await app.close();
});
