import { arch, cpus, platform } from "node:os";
import { createApp, createEventBus, createToken, defineModule, type Provider } from "../index.ts";
import { Injector } from "../src/container/injector/index.ts";
import { ModuleCompiler } from "../src/module/compiler.ts";

interface BenchOptions {
  readonly iterations?: number;
  readonly samples?: number;
  readonly warmup?: number;
}

const numberFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

function report(name: string, iterations: number, samples: readonly number[]): void {
  const sorted = [...samples].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)]!;
  const ops = (iterations / median) * 1000;
  console.log(
    `${name.padEnd(46)} ${numberFormat.format(ops).padStart(14)} ops/s   median ${median.toFixed(3)} ms`,
  );
}

function benchSync(name: string, fn: () => unknown, options: BenchOptions = {}): void {
  const { iterations = 10_000, samples = 5, warmup = Math.min(iterations, 200) } = options;
  for (let index = 0; index < warmup; index++) fn();
  const times: number[] = [];
  for (let sample = 0; sample < samples; sample++) {
    const started = performance.now();
    for (let index = 0; index < iterations; index++) fn();
    times.push(performance.now() - started);
  }
  report(name, iterations, times);
}

async function benchAsync(
  name: string,
  fn: () => Promise<unknown>,
  options: BenchOptions = {},
): Promise<void> {
  const { iterations = 1_000, samples = 5, warmup = Math.min(iterations, 50) } = options;
  for (let index = 0; index < warmup; index++) await fn();
  const times: number[] = [];
  for (let sample = 0; sample < samples; sample++) {
    const started = performance.now();
    for (let index = 0; index < iterations; index++) await fn();
    times.push(performance.now() - started);
  }
  report(name, iterations, times);
}

async function hotResolve(size: number): Promise<void> {
  const tokens = Array.from({ length: size }, (_, index) => createToken<number>(`token-${index}`));
  const providers: Provider[] = tokens.map((token, index) => ({ provide: token, useValue: index }));
  const app = createApp({ providers });
  await app.init();
  let cursor = 0;
  await benchAsync(
    `${size} providers hot resolve`,
    async () => {
      await app.resolve(tokens[cursor++ % tokens.length]!);
    },
    { iterations: size >= 10_000 ? 20_000 : 50_000, warmup: 20_000 },
  );
  let syncCursor = 0;
  benchSync(`${size} providers sync get`, () => app.get(tokens[syncCursor++ % tokens.length]!), {
    iterations: size >= 10_000 ? 500_000 : 2_000_000,
  });
  await app.close();
}

async function startupChain(size: number): Promise<void> {
  const tokens = Array.from({ length: size }, (_, index) => createToken<object>(`chain-${index}`));
  const providers: Provider[] = tokens.map((token, index) => ({
    provide: token,
    inject: index === 0 ? [] : [tokens[index - 1]!],
    useFactory: index === 0 ? () => ({}) : (previous: object) => ({ previous }),
  }));
  const module = { providers };
  await benchAsync(
    `init+close dependency chain (${size})`,
    async () => {
      const app = createApp(module);
      await app.init();
      await app.close();
    },
    { iterations: size >= 50 ? 300 : 400, samples: 5, warmup: 10 },
  );
}

console.log("Sunx Core benchmarks");
console.log(`Bun ${Bun.version} | ${platform()} ${arch()} | ${cpus().length} logical CPUs`);
console.log(`CPU: ${cpus()[0]?.model ?? "unknown"}`);
console.log(
  "Each row reports the median of 5 samples after warmup; ops/s is derived from measured wall time.\n",
);

class Plain {
  constructor(readonly value = 0) {}
}
benchSync("manual new", () => new Plain(1), { iterations: 2_000_000 });

await benchAsync("baseline: await Promise.resolve()", () => Promise.resolve(), {
  iterations: 100_000,
});
await hotResolve(100);
await hotResolve(1_000);
await hotResolve(10_000);
await startupChain(10);
await startupChain(50);

{
  const SINGLETON = createToken<object>("singleton");
  const SCOPED = createToken<object>("scoped");
  const TRANSIENT = createToken<object>("transient");
  const app = createApp({
    providers: [
      { provide: SINGLETON, useFactory: () => ({}) },
      { provide: SCOPED, scope: "scoped", useFactory: () => ({}) },
      { provide: TRANSIENT, scope: "transient", useFactory: () => ({}) },
    ],
  });
  await app.init();
  await benchAsync("singleton hot resolve", () => app.resolve(SINGLETON), {
    iterations: 50_000,
    warmup: 20_000,
  });
  benchSync("singleton hot get", () => app.get(SINGLETON), { iterations: 2_000_000 });
  const scope = app.createScope();
  await scope.resolve(SCOPED);
  await benchAsync("scoped hot resolve", () => scope.resolve(SCOPED), { iterations: 50_000 });
  await benchAsync("transient create", () => scope.resolve(TRANSIENT), { iterations: 20_000 });
  await benchAsync(
    "concurrent scoped first resolve",
    async () => {
      const fresh = app.createScope();
      await Promise.all([fresh.resolve(SCOPED), fresh.resolve(SCOPED)]);
      await fresh.dispose();
    },
    { iterations: 2_000 },
  );
  await scope.dispose();
  await app.close();
}

{
  const RESOURCE = createToken<object>("resource");
  const module = defineModule({ providers: [{ provide: RESOURCE, useFactory: async () => ({}) }] });
  await benchAsync(
    "compile + concurrent singleton first resolve",
    async () => {
      const injector = new Injector(new ModuleCompiler().compile(module));
      await Promise.all([injector.resolve(RESOURCE), injector.resolve(RESOURCE)]);
      await injector.destroy();
    },
    { iterations: 1_000, samples: 5, warmup: 20 },
  );
}

{
  const imports = Array.from({ length: 1_000 }, (_, index) =>
    defineModule({ name: `Module-${index}` }),
  );
  const root = defineModule({ imports });
  await benchAsync(
    "init+close with 1,000 modules",
    async () => {
      const app = createApp(root);
      await app.init();
      await app.close();
    },
    { iterations: 20, samples: 5, warmup: 3 },
  );
}

{
  const lifecycle = defineModule({
    providers: [
      {
        provide: "lifecycle",
        useFactory: () => ({
          onModuleInit() {},
          onApplicationBootstrap() {},
          onApplicationShutdown() {},
          onModuleDestroy() {},
          dispose() {},
        }),
      },
    ],
  });
  await benchAsync(
    "init+start+close lifecycle hooks",
    async () => {
      const app = createApp(lifecycle);
      await app.init();
      await app.start();
      await app.close();
    },
    { iterations: 2_000, samples: 5, warmup: 20 },
  );
}

{
  const bus = createEventBus();
  for (let index = 0; index < 10; index++) bus.on("tick", () => {});
  benchSync("event emit with 10 listeners", () => bus.emit("tick", 1), { iterations: 500_000 });
}
