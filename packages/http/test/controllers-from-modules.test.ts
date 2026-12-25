import { expect, test } from "bun:test";
import { defineModule, Module, type DynamicModule } from "@sunxjs/core";
import { Controller, controllersFromModules, Get } from "../index.ts";
import { localMetadata } from "./support.ts";

@Controller("/one")
class OneController {
  @Get("/")
  one() {
    return { id: 1 };
  }
}
localMetadata(OneController);

@Controller("/two")
class TwoController {
  @Get("/")
  two() {
    return { id: 2 };
  }
}
localMetadata(TwoController);

class NotAController {}
localMetadata(NotAController);

@Controller("/imported")
class ImportedController {
  @Get("/")
  imported() {
    return { id: 3 };
  }
}
localMetadata(ImportedController);

test("controllersFromModules scans only local module providers and supports class/useClass", () => {
  const base = defineModule({
    providers: [OneController, NotAController],
  });
  const dynamic: DynamicModule = {
    module: base,
    providers: [{ provide: "two", useClass: TwoController }],
  };
  const imported = defineModule({ providers: [ImportedController] });
  const root = defineModule({ imports: [imported], providers: [] });

  expect(controllersFromModules([dynamic])).toEqual([
    { controller: OneController, module: dynamic },
    { controller: "two", module: dynamic },
  ]);
  expect(controllersFromModules([root])).toEqual([]);
  expect(controllersFromModules([root, imported])).toEqual([
    { controller: ImportedController, module: imported },
  ]);
  expect(Object.isFrozen(controllersFromModules([dynamic]))).toBe(true);
});

test("controllersFromModules accepts @Module classes", () => {
  @Module({ providers: [OneController] })
  class DecoratedModule {}

  expect(controllersFromModules([DecoratedModule])).toEqual([
    { controller: OneController, module: DecoratedModule },
  ]);
});

test("controllersFromModules detects controller instances behind useValue and skips non-class providers", () => {
  const instance = new OneController() as unknown as { constructor: Function };
  const feature = defineModule({
    providers: [
      { provide: "instance", useValue: instance },
      { provide: "factory", useFactory: () => new OneController() },
      { provide: "plain", useValue: {} },
      null as never,
    ],
  });
  expect(controllersFromModules([feature])).toEqual([{ controller: "instance", module: feature }]);
  expect(controllersFromModules([null as never, 42 as never, defineModule({})])).toEqual([]);
});
