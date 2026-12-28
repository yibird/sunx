# @sunxjs/devtools

Development-only visual inspector dashboard for Sunx applications (`/__sunx`).

- Disabled automatically when `NODE_ENV === "production"` unless `allowInProduction: true`.
- Displays overview metrics, latency percentiles, DI dependency graph, compiled route tiers (`static` / `tier1` / `tier2` / `tier3`), live HTTP traces, schedule snapshots with manual trigger, and live SSE logs.

```ts
import { defineModule } from "@sunxjs/core";
import { HttpModule } from "@sunxjs/http";
import { DevToolsModule } from "@sunxjs/devtools";

export const AppModule = defineModule({
  name: "App",
  imports: [HttpModule.forRoot(), DevToolsModule.forRoot()],
});
```
