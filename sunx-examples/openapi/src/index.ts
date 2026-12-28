import { defineModule } from "@sunxjs/core";
import { defineController, HttpFactory, HttpModule } from "@sunxjs/http";
import { generateDocument, generateTypeScriptClient, OpenApiModule } from "@sunxjs/openapi";
import { z } from "zod";

export const BookSchema = z.object({ id: z.string(), title: z.string() });

export const BooksController = defineController(
  { name: "BooksController", path: "/books" },
  (r) => {
    r.get("/", () => [{ id: "1", title: "Sunx Handbook" }]);
    r.post("/", { body: z.object({ title: z.string().min(1) }) }, ({ valid }) => ({
      id: "2",
      title: valid.body.title,
    }));
  },
);

export function createOpenApiApp() {
  return HttpFactory.create(
    defineModule({
      name: "OpenApiDemo",
      imports: [
        HttpModule.forRoot({ logRoutes: false, banner: false, session: false }),
        OpenApiModule.forRoot({ title: "Books API", version: "1.0.0" }),
      ],
      providers: [BooksController],
    }),
    { logger: false },
  );
}

export function buildSdk() {
  const { document } = generateDocument({
    title: "Books API",
    version: "1.0.0",
    controllers: [BooksController],
  });
  return { document, sdk: generateTypeScriptClient(document, { tanstackQuery: true }) };
}

if (import.meta.main) {
  console.log(buildSdk().sdk.slice(0, 600));
}
