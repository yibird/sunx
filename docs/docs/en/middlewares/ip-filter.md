# IP Filter (`@sunxjs/http-ip-filter`)

`@sunxjs/http-ip-filter` compiles IPv4/IPv6 addresses and CIDR blocks at startup into compact 32-bit unsigned masks (`Uint32Array`) and 128-bit `BigInt` masks, automatically normalizing IPv4-mapped addresses (`::ffff:a.b.c.d`). The hot path uses **zero regular expressions, zero allocations, and zero `Promise` overhead** (`sync: true`).

## Installation

```bash
bun add @sunxjs/http-ip-filter
```

## API

### `ipFilter(options: IpFilterOptions): HttpMiddleware`

At least one of `allow` or `deny` is required; `deny` always takes precedence over `allow`.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `allow` | `readonly string[]` | `undefined` | Allowlist of IPs or CIDRs (unmatched IPs are rejected) |
| `deny` | `readonly string[]` | `undefined` | Denylist of IPs or CIDRs (takes precedence over `allow`) |
| `denyUnknown` | `boolean` | `false` | Reject when `ctx.ip` is `undefined` and only `deny` is set |
| `getIp` | `(ctx: HttpContext) => string \| undefined` | `(ctx) => ctx.ip` | Custom client IP extractor |
| `skip` | `(ctx: HttpContext) => boolean` | `undefined` | Skip filtering when returning `true` |
| `message` | `string` | `"Forbidden"` | Error message passed to `ForbiddenError` (`403`) |
| `onDeny` | `(ip: string \| undefined, ctx: HttpContext) => Response \| Promise<Response>` | `undefined` | Custom rejection response factory |

### `compileIpMatcher(rules: readonly string[]): CompiledIpMatcher`

Standalone precompiled matcher reusable outside HTTP middleware (e.g., WebSocket upgrade checks).

## Examples

### Basic: Internal Allowlist with Excluded Subnet

```ts
import { Controller, Get, Middleware } from "@sunxjs/http";
import { ipFilter } from "@sunxjs/http-ip-filter";

@Middleware(
  ipFilter({
    allow: ["10.0.0.0/8", "192.168.0.0/16", "2001:db8::/32", "::1"],
    deny: ["10.0.99.0/24"],
    skip: (ctx) => ctx.path === "/admin/health",
  }),
)
@Controller("/admin")
export class AdminController {
  @Get("/metrics")
  metrics() {
    return { status: "ok" };
  }
}
```

### Advanced: Custom `onDeny` Response & `compileIpMatcher()`

```ts
import { compileIpMatcher, ipFilter } from "@sunxjs/http-ip-filter";

export const strictIpFilter = ipFilter({
  deny: ["203.0.113.0/24"],
  denyUnknown: true,
  onDeny: (ip) =>
    Response.json({ error: "IP blocked", ip: ip ?? null }, { status: 403 }),
});

const internalMatcher = compileIpMatcher(["10.0.0.0/8", "::ffff:10.0.0.1"]);
console.log(internalMatcher.matches("10.1.2.3")); // true
```
