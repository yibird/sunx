import { defineModule } from "@sunxjs/core";
import { HttpFactory, HttpModule } from "@sunxjs/http";
import { proxy } from "@sunxjs/http-proxy";

export function createGateway(upstreamUrl: string) {
  return HttpFactory.create(
    defineModule({
      name: "ProxyDemo",
      imports: [
        HttpModule.forRoot({
          logRoutes: false,
          banner: false,
          session: false,
          middleware: [proxy({ target: upstreamUrl, prefix: "/upstream", stripPrefix: true })],
        }),
      ],
    }),
    { logger: false },
  );
}
if (import.meta.main) {
  console.log("Run bun test to exercise live streaming reverse proxy.");
}
