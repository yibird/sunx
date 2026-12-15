import { defineModule } from "@sunxjs/core";
import { Controller, Get, HttpError, HttpStatus } from "@sunxjs/http";
import { serveExample } from "./_shared.ts";

@Controller("/errors")
class ErrorsController {
  @Get("/teapot")
  teapot() {
    throw new HttpError(HttpStatus.IM_A_TEAPOT, "I'm a teapot", {
      details: { reason: "short and stout" },
      headers: { "x-example-error": "teapot" },
    });
  }

  @Get("/hidden")
  hidden() {
    throw new HttpError(HttpStatus.INTERNAL_SERVER_ERROR, "secret implementation detail", {
      expose: false,
    });
  }

  @Get("/response")
  response() {
    throw new Response("raw error response", {
      status: HttpStatus.CONFLICT,
      headers: { "content-type": "text/plain" },
    });
  }

  @Get("/boom")
  boom() {
    throw new Error("unhandled domain failure");
  }
}

const feature = defineModule({
  name: "Errors",
  providers: [ErrorsController],
});

await serveExample({
  name: "Errors",
  feature,
  controllers: [ErrorsController],
});
