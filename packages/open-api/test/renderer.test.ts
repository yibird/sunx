import { describe, expect, test } from "bun:test";
import {
  PackageAssets,
  embedJson,
  renderShell,
  type AssetPackage,
  type OpenApiDocument,
  type PageOptions,
} from "../index.ts";
import { resolveRendererAssets } from "../src/renderers/assets.ts";
import { ScalarRenderer } from "../src/renderers/scalar/index.ts";
import { renderScalarOptions } from "../src/renderers/scalar/options.ts";
import { SwaggerRenderer } from "../src/renderers/swagger/index.ts";
import { renderSwaggerOptions } from "../src/renderers/swagger/options.ts";

const document: OpenApiDocument = {
  openapi: "3.1.0",
  info: {
    title: "Payments",
    version: "1.4.0",
    description: "</script><script>alert('x')</script>",
  },
  tags: [],
  paths: {},
  components: { schemas: {} },
};

const pageOptions: PageOptions = {
  jsonHref: "/openapi.json",
  mountedAt: "/docs",
  warnings: ["<b>unsafe warning</b>"],
};

describe("ScalarRenderer", () => {
  test("renders a zero-install CDN page", async () => {
    const html = await new ScalarRenderer({ assets: "cdn", theme: "purple" }).page(
      document,
      pageOptions,
    );
    expect(html).toContain(
      "https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.68.0/dist/browser/standalone.js",
    );
    expect(html).not.toContain("/docs/standalone.js");
    expect(html).toContain("Scalar.createApiReference");
    expect(html).toContain("options.content=content");
    expect(html).toContain('"withDefaultFonts":false');
    expect(html).toContain('"theme":"purple"');
    expect(html).toContain("/openapi.json");
  });

  test("escapes the embedded document, title and warnings", async () => {
    const html = await new ScalarRenderer({
      assets: "cdn",
      title: '<img src=x onerror="alert(1)">',
    }).page(document, pageOptions);

    expect(html).not.toContain("</script><script>alert('x')</script>");
    expect(html).toContain("\\u003c/script>");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x");
    expect(html).toContain("&lt;b&gt;unsafe warning&lt;/b&gt;");
  });

  test("CDN mode does not serve local assets", async () => {
    const response = await new ScalarRenderer({ assets: "cdn" }).asset("standalone.js");
    expect(response.status).toBe(404);
  });

  test("supports custom asset URLs", async () => {
    const renderer = new ScalarRenderer({
      assets: {
        scripts: ["/static/scalar.js"],
        styles: ["/static/scalar.css"],
        favicon: "/static/icon.png",
      },
    });
    const html = await renderer.page(document, pageOptions);
    expect(html).toContain("/static/scalar.js");
    expect(html).toContain("/static/scalar.css");
    expect(html).toContain("/static/icon.png");
    expect((await renderer.asset("standalone.js")).status).toBe(404);
  });

  test("reserved options cannot replace the document", () => {
    const options = renderScalarOptions({
      extra: {
        url: "/other.json",
        content: { openapi: "3.0.0" },
        spec: { openapi: "3.0.0" },
        theme: "moon",
      },
    });
    expect(options).toContain('"theme":"moon"');
    expect(options).not.toContain('"url"');
    expect(options).not.toContain('"content"');
    expect(options).not.toContain('"spec"');
  });

  test("rejects function-valued extra options", () => {
    expect(() => renderScalarOptions({ extra: { onReady: () => undefined } })).toThrow(
      /JSON-serializable/,
    );
  });
});

describe("SwaggerRenderer", () => {
  test("renders a zero-install CDN page with safe defaults", async () => {
    const html = await new SwaggerRenderer({ assets: "cdn" }).page(document, pageOptions);
    expect(html).toContain(
      "https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.32.14/swagger-ui-bundle.js",
    );
    expect(html).toContain("https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.32.14/swagger-ui.css");
    expect(html).not.toContain("/docs/swagger-ui-bundle.js");
    expect(html).toContain("SwaggerUIBundle");
    expect(html).toContain('"layout":"BaseLayout"');
    expect(html).toContain('"validatorUrl":null');
    expect(html).toContain("options.presets=[SwaggerUIBundle.presets.apis]");
  });

  test("CDN mode does not serve local assets", async () => {
    expect((await new SwaggerRenderer({ assets: "cdn" }).asset("swagger-ui.css")).status).toBe(404);
  });

  test("reserved options cannot replace the document or mount point", () => {
    const options = renderSwaggerOptions({
      extra: {
        spec: { openapi: "3.0.0" },
        url: "/other.json",
        dom_id: "#other",
        safe: true,
      },
    });
    expect(options).toContain('"safe":true');
    expect(options).not.toContain('"spec"');
    expect(options).not.toContain('"url"');
    expect(options).not.toContain('"dom_id"');
  });

  test("rejects function-valued extra options", () => {
    expect(() => renderSwaggerOptions({ extra: { requestInterceptor: () => undefined } })).toThrow(
      /JSON-serializable/,
    );
  });
});

describe("PackageAssets", () => {
  test("resolves an installed package and serves allow-listed files", async () => {
    const pkg: AssetPackage = {
      name: "@sunxjs/core",
      files: {
        "index.ts": "text/plain; charset=utf-8",
        "missing.ts": "text/plain; charset=utf-8",
      },
    };
    const assets = await PackageAssets.resolve(pkg);
    expect(assets.pathOf("index.ts").endsWith("index.ts")).toBe(true);
    expect(assets.href("/docs", "index.ts")).toBe(
      `/docs/index.ts?v=${encodeURIComponent(assets.version)}`,
    );

    const response = await PackageAssets.serve(pkg, "index.ts");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("immutable");
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await response.text()).toContain("createApp");

    expect((await PackageAssets.serve(pkg, "missing.ts")).status).toBe(404);
    PackageAssets.reset();
  });

  test("builds package-mode hrefs with the installed version", async () => {
    const resolved = await resolveRendererAssets(
      "package",
      {
        name: "@sunxjs/core",
        files: { "index.ts": "text/plain; charset=utf-8" },
      },
      { scripts: ["/cdn/script.js"], styles: [] },
      "/docs",
      { scripts: ["index.ts"], styles: [], favicon: "index.ts" },
    );
    expect(resolved.scripts).toHaveLength(1);
    expect(resolved.scripts[0]).toMatch(/^\/docs\/index\.ts\?v=/);
    expect(resolved.styles).toEqual([]);
    expect(resolved.favicon).toBe(resolved.scripts[0]);
    PackageAssets.reset();
  });

  test("checks the allow-list before resolving the package", async () => {
    const pkg = {
      name: "@sunxjs/openapi-missing-peer-for-test",
      files: { "asset.js": "text/javascript; charset=utf-8" },
    };
    const missing = await PackageAssets.serve(pkg as never, "other.js");
    expect(missing.status).toBe(404);

    await expect(PackageAssets.serve(pkg as never, "asset.js")).rejects.toThrow(
      /optional peer dependency: bun add @sunxjs\/openapi-missing-peer-for-test/,
    );
  });
});

test("renderShell embeds the document and escapes HTML", () => {
  const html = renderShell(document, {
    mountId: "app",
    scripts: ["/app/script.js?x=<script>"],
    boot: "console.log('ok');",
    jsonHref: "/openapi.json?a=<b>",
    warnings: ["<script>alert(1)</script>"],
  });
  expect(html).toContain("sunx-openapi-document");
  expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  expect(html).toContain("/app/script.js?x=&lt;script&gt;");
  expect(html).not.toContain("</script><script>alert('x')</script>");
});

test("embedJson cannot close a script block", () => {
  const encoded = embedJson({ value: "</script><script>alert(1)</script>" });
  expect(encoded).not.toContain("</script>");
  expect(encoded).toContain("\\u003c/script>");
  expect(embedJson(undefined)).toBe("null");
});
