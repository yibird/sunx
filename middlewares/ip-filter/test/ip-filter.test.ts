import { describe, expect, test } from "bun:test";
import { Module } from "@sunxjs/core";
import {
  Controller,
  Get,
  HttpDefinitionError,
  HttpFactory,
  HttpModule,
  type HttpContext,
} from "@sunxjs/http";
import { compileIpMatcher, ipFilter } from "../index.ts";

describe("@sunxjs/http-ip-filter", () => {
  test("preserves zero-Promise synchronous return on allowed IPs", () => {
    const mw = ipFilter({ allow: ["10.0.0.0/8"] });
    expect(mw.sync).toBe(true);
    const fakeCtx = { ip: "10.12.34.56" } as unknown as HttpContext;
    const raw = mw.handle(fakeCtx, (() => new Response("allowed")) as never);
    expect(raw instanceof Response).toBe(true);
    expect(raw instanceof Promise).toBe(false);
  });

  test("compiles 32-bit IPv4 masks, 128-bit IPv6 BigInt masks, and bidirectional ::ffff:a.b.c.d normalization", () => {
    const matcher = compileIpMatcher([
      "10.0.0.0/8",
      "192.168.1.42",
      "::ffff:172.16.0.0/108",
      "2001:db8:abcd::/48",
      "::1",
    ]);
    expect(matcher.ipv4RuleCount).toBe(3);
    expect(matcher.ipv6RuleCount).toBe(2);

    // IPv4 + IPv4-mapped IPv6 matching against IPv4 CIDR
    expect(matcher.matches("10.255.0.1")).toBe(true);
    expect(matcher.matches("::ffff:10.1.2.3")).toBe(true);
    expect(matcher.matches("0:0:0:0:0:ffff:0a01:0203")).toBe(true);
    expect(matcher.matches("11.0.0.1")).toBe(false);

    // Pure IPv4 matching against ::ffff:172.16.0.0/108 (normalized to 172.16.0.0/12)
    expect(matcher.matches("172.31.255.254")).toBe(true);
    expect(matcher.matches("172.32.0.1")).toBe(false);

    // Pure 128-bit IPv6 + zone ID + bracketed host
    expect(matcher.matches("2001:db8:abcd:0001::ff")).toBe(true);
    expect(matcher.matches("[2001:db8:abcd::1%eth0]")).toBe(true);
    expect(matcher.matches("2001:db8:abce::1")).toBe(false);
    expect(matcher.matches("::1")).toBe(true);
    expect(matcher.matches("::2")).toBe(false);

    // Rejects malformed / octal-ambiguous runtime inputs safely
    expect(matcher.matches("")).toBe(false);
    expect(matcher.matches("10.01.0.1")).toBe(false);
    expect(matcher.matches("999.1.1.1")).toBe(false);
    expect(matcher.matches("2001:::1")).toBe(false);
  });

  test("enforces deny-before-allow precedence and blocks unknown IPs under allow mode", async () => {
    @Controller("/admin")
    class AdminController {
      @Get("/stats")
      stats() {
        return { ok: true };
      }
    }

    @Module({
      imports: [
        HttpModule.forRoot({
          server: { trustedProxies: true },
          controllers: [AdminController],
          middleware: [
            ipFilter({
              allow: ["10.0.0.0/8", "2001:db8::/32"],
              deny: ["10.0.66.0/24"],
            }),
          ],
        }),
      ],
      providers: [AdminController],
    })
    class AppModule {}

    const app = await HttpFactory.create(AppModule);

    const allowedV4 = await app.inject({
      method: "GET",
      path: "/admin/stats",
      headers: { "x-forwarded-for": "::ffff:10.0.1.9" },
    });
    expect(allowedV4.status).toBe(200);

    const deniedSubnet = await app.inject({
      method: "GET",
      path: "/admin/stats",
      headers: { "x-forwarded-for": "10.0.66.5" },
    });
    expect(deniedSubnet.status).toBe(403);

    const outsideAllow = await app.inject({
      method: "GET",
      path: "/admin/stats",
      headers: { "x-forwarded-for": "203.0.113.10" },
    });
    expect(outsideAllow.status).toBe(403);

    const missingIp = await app.inject({
      method: "GET",
      path: "/admin/stats",
    });
    expect(missingIp.status).toBe(403);

    await app.close();
  });

  test("validates CIDR syntax and options at startup", () => {
    expect(() => ipFilter({} as never)).toThrow(HttpDefinitionError);
    expect(() => ipFilter({ allow: ["10.0.0.0/33"] })).toThrow(HttpDefinitionError);
    expect(() => ipFilter({ allow: ["2001:db8::/129"] })).toThrow(HttpDefinitionError);
    expect(() => ipFilter({ allow: ["not-an-ip"] })).toThrow(HttpDefinitionError);
    expect(() => ipFilter({ allow: ["127.0.0.1"], unknown: 1 } as never)).toThrow(
      HttpDefinitionError,
    );
  });
});
