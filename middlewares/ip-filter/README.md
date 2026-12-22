# @sunxjs/http-ip-filter

Zero-dependency nanosecond IP and CIDR allow/deny middleware for `@sunxjs/http`. Compiles IPv4 blocks into packed 32-bit unsigned masks (`Uint32Array`) and IPv6 blocks into 128-bit `BigInt` masks at startup, automatically normalizing IPv4-mapped `::ffff:a.b.c.d` addresses with zero regular expressions and zero Promise allocations on the hot path.

## Installation

```bash
bun add @sunxjs/http-ip-filter
```

## Usage

```ts
import { HttpModule } from "@sunxjs/http";
import { ipFilter } from "@sunxjs/http-ip-filter";

HttpModule.forRoot({
  server: { trustedProxies: 1 },
  middleware: [
    ipFilter({
      allow: ["10.0.0.0/8", "192.168.0.0/16", "2001:db8::/32", "::1"],
      deny: ["10.0.99.0/24"],
    }),
  ],
});
```
