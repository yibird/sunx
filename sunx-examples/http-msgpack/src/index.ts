import { defineModule } from "@sunxjs/core";
import { defineController, HttpFactory, HttpModule } from "@sunxjs/http";
import { decodeMsgpack, encodeMsgpack, msgpack } from "@sunxjs/http-msgpack";

export { decodeMsgpack, encodeMsgpack };
export function createApp() {
  const Ctrl = defineController({ name: "RpcBinCtrl", path: "/" }, (r) => {
    r.post("/echo", (ctx) => ({ echoed: ctx.parsedBody }));
  });
  return HttpFactory.create(
    defineModule({
      name: "MsgpackDemo",
      imports: [
        HttpModule.forRoot({
          logRoutes: false,
          banner: false,
          session: false,
          middleware: [msgpack()],
        }),
      ],
      providers: [Ctrl],
    }),
    { logger: false },
  );
}
if (import.meta.main) {
  console.log("roundtrip:", decodeMsgpack(encodeMsgpack({ ok: true })));
}
