import { defineModule } from "@sunxjs/core";
import { Controller, createMetadataKey, Get, SetMetadata, type HttpContext } from "@sunxjs/http";
import { serveExample } from "./_shared.ts";

const ROLES = createMetadataKey<string[]>("example:roles");

@Controller("/metadata")
class MetadataController {
  @Get("/")
  @SetMetadata(ROLES, ["admin", "editor"])
  index(ctx: HttpContext) {
    return {
      roles: ctx.route.metadata.get(ROLES),
    };
  }
}

const feature = defineModule({
  name: "Metadata",
  providers: [MetadataController],
});

await serveExample({
  name: "Metadata",
  feature,
  controllers: [MetadataController],
});
