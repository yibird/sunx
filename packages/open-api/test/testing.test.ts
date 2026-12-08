import { expect, test } from "bun:test";
import { verifyDocsRendererContract } from "../src/testing/contracts.ts";
import type { DocsRenderer } from "../src/renderer.ts";

const renderer: DocsRenderer = {
  page(document, options) {
    return `<!doctype html><html><head><title>${document.info.title}</title></head><body>${options.jsonHref}</body></html>`;
  },
  asset(name) {
    return name === "app.css"
      ? new Response("body{}", { status: 200, headers: { "content-type": "text/css" } })
      : new Response("not found", { status: 404 });
  },
};

test("the DocsRenderer contract verifies page and assets", async () => {
  await verifyDocsRendererContract(renderer, { assets: ["app.css"] });
});

test("the DocsRenderer contract reports invalid pages and assets", async () => {
  await expect(
    verifyDocsRendererContract({ page: () => "plain text", asset: renderer.asset }),
  ).rejects.toThrow("DocsRenderer contract failed [page]");

  await expect(verifyDocsRendererContract(renderer, { assets: ["missing.css"] })).rejects.toThrow(
    'DocsRenderer contract failed [asset]: asset("missing.css") returned 404, expected 200',
  );

  await expect(
    verifyDocsRendererContract(
      {
        page: renderer.page,
        asset: (name) => (name === "known.css" ? new Response("x") : renderer.asset(name)),
      },
      { assets: [], unknownAsset: "known.css" },
    ),
  ).rejects.toThrow(
    'DocsRenderer contract failed [unknown asset]: asset("known.css") returned 200, expected 404',
  );
});
