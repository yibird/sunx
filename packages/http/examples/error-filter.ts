import { defineModule, Injectable, LOGGER, type Logger } from "@sunxjs/core";
import {
  Controller,
  ErrorFilter,
  Get,
  HttpError,
  HttpStatus,
  type HttpContext,
} from "@sunxjs/http";
import { serveExample } from "./_shared.ts";

class DomainError extends Error {
  constructor(readonly code: string) {
    super(`Domain failure: ${code}`);
    this.name = "DomainError";
  }
}

/** 类形式可以由容器构造，因此可以注入 Logger、Config 等依赖。 */
@Injectable(LOGGER)
class DomainErrorFilter extends ErrorFilter {
  constructor(private readonly logger: Logger) {
    super(logger);
  }

  override handleError(error: unknown, ctx: HttpContext): Response | Promise<Response> {
    if (error instanceof DomainError) {
      this.logger.debug("Domain error mapped", { code: error.code });
      return ctx.json(
        { error: "domain_error", code: error.code },
        { status: HttpStatus.UNPROCESSABLE_ENTITY },
      );
    }
    return super.handleError(error, ctx);
  }
}

@Controller("/domain-filter")
class DomainController {
  @Get("/conflict")
  conflict() {
    throw new DomainError("duplicate-name");
  }

  @Get("/teapot")
  teapot() {
    throw new HttpError(HttpStatus.IM_A_TEAPOT, "super.handleError still handles this");
  }
}

const feature = defineModule({
  name: "ErrorFilter",
  providers: [DomainErrorFilter, DomainController],
});

await serveExample({
  name: "ErrorFilter",
  feature,
  http: { onError: DomainErrorFilter },
  controllers: [DomainController],
});
