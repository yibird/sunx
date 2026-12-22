# IP 过滤 (`@sunxjs/http-ip-filter`)

`@sunxjs/http-ip-filter` 在启动期将 IPv4/IPv6 地址与 CIDR 网段预编译为紧凑的 32 位无符号掩码表（`Uint32Array`）与 128 位 `BigInt` 掩码表，并自动双向规范化 IPv4 映射地址 `::ffff:a.b.c.d`。热路径**零正则表达式、零对象分配、零 `Promise` 开销**（`sync: true`）。

## 安装

```bash
bun add @sunxjs/http-ip-filter
```

## API

### `ipFilter(options: IpFilterOptions): HttpMiddleware`

`allow` 与 `deny` 至少需要配置一项；`deny` 优先级始终高于 `allow`。

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `allow` | `readonly string[]` | `undefined` | 白名单 IP 或 CIDR 列表（配置后未命中一律拒绝） |
| `deny` | `readonly string[]` | `undefined` | 黑名单 IP 或 CIDR 列表（优先级高于 `allow`） |
| `denyUnknown` | `boolean` | `false` | 仅配置 `deny` 且 `ctx.ip` 为 `undefined` 时是否拒绝（配置 `allow` 时未知 IP 始终拒绝） |
| `getIp` | `(ctx: HttpContext) => string \| undefined` | `(ctx) => ctx.ip` | 自定义提取客户端 IP 的函数 |
| `skip` | `(ctx: HttpContext) => boolean` | `undefined` | 返回 `true` 时跳过检查 |
| `message` | `string` | `"Forbidden"` | 拒绝时抛出的 `ForbiddenError`（`403`）错误消息 |
| `onDeny` | `(ip: string \| undefined, ctx: HttpContext) => Response \| Promise<Response>` | `undefined` | 自定义拒绝响应工厂 |

### `compileIpMatcher(rules: readonly string[]): CompiledIpMatcher`

独立导出的预编译匹配器，便于在业务代码或 WebSocket 握手校验中复用：

```ts
export interface CompiledIpMatcher {
  matches(ip: string): boolean;
  readonly ipv4RuleCount: number;
  readonly ipv6RuleCount: number;
}
```

## 具体例子

### 基础：内网管理后台白名单 + 黑名单排除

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

### 进阶：自定义 `onDeny` 响应与独立 `compileIpMatcher()`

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
console.log(internalMatcher.ipv4RuleCount); // 2
```
