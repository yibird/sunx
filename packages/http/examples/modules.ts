import { defineModule } from "@sunxjs/core";
import { Controller, WebSocket, Get, OnOpen, type SocketContext } from "@sunxjs/http";
import { serveExample } from "./_shared.ts";

@Controller("/discovered")
class DiscoveredController {
  @Get("/")
  index() {
    return { discovered: true };
  }
}

@WebSocket("/discovered-ws")
class DiscoveredGateway {
  @OnOpen()
  open(ctx: SocketContext): void {
    ctx.send("discovered");
  }
}

const feature = defineModule({
  providers: [DiscoveredController, DiscoveredGateway],
});

await serveExample({
  name: "Modules",
  feature,
  // 默认会扫描全图；modules 用于把扫描范围限制在指定模块。
  http: { modules: [feature] },
});
