import { defineModule } from "@sunxjs/core";
import { Controller, Get } from "@sunxjs/http";
import type { GenerateDocumentOptions } from "../../index.ts";

@Controller("/mod")
class ModCtrl {
  @Get("/")
  ok() {
    return null;
  }
}

const modFeature = defineModule({ name: "ModFeature", providers: [ModCtrl] });

export default {
  title: "DefaultMod",
  version: "1.0.0",
  modules: [modFeature],
} satisfies GenerateDocumentOptions;

export const noControllers = {
  title: "WarnDoc",
  version: "1.0.0",
  controllers: [],
} satisfies GenerateDocumentOptions;

export const notObject = 42;
