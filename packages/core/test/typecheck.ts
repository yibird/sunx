import {
  Config,
  createApp,
  createEventBus,
  createToken,
  defineModule,
  Global,
  inject,
  loadConfig,
  LOGGER,
  Module,
  provideFactory,
  type Injected,
  type Logger,
  type ResolvedToken,
  type StandardSchemaV1,
} from "../index.ts";

const COUNT = createToken<number>("count");
const NAME = createToken<string>("name");
const COUNTER_ALIAS = createToken<number>("counter-alias");
const RAW_SYMBOL = Symbol("raw");
class CounterService {
  readonly value = 1;
}
class ParameterizedService {
  constructor(readonly count: number) {}
}
const SERVICE = createToken<CounterService>("service");
defineModule({
  providers: [
    { provide: COUNT, useValue: 0 },
    { provide: COUNTER_ALIAS, useAlias: COUNT },
  ],
});
defineModule({ providers: [{ provide: COUNT, useFactory: async () => 42 }] });
defineModule({ providers: [{ provide: SERVICE, useClass: CounterService }] });
// @ts-expect-error 类型化 Token 不能绑定不兼容的值。
defineModule({ providers: [{ provide: COUNT, useValue: "zero" }] });
// @ts-expect-error 类型化 Token 的 useClass 必须实现目标类型。
defineModule({ providers: [{ provide: COUNT, useClass: CounterService }] });
// @ts-expect-error 别名的目标必须能提供声明的类型。
defineModule({ providers: [{ provide: COUNT, useAlias: NAME }] });
// @ts-expect-error 校验异步工厂最终兑现的值，而不是只校验是否返回 Promise。
defineModule({ providers: [{ provide: COUNT, useFactory: async () => "zero" }] });
const valid = defineModule({ providers: [{ provide: COUNT, useFactory: () => 1 }] });
// @ts-expect-error Factory output must match its typed token.
defineModule({ providers: [{ provide: COUNT, useFactory: () => "not a number" }] });
// @ts-expect-error @Module 同样校验类型化 Token 的 Provider 兼容性。
@Module({ providers: [{ provide: COUNT, useValue: "bad" }] })
class InvalidModule {}

// @Global() @Module() 内无显式返回类型标注的 useFactory 不应触发 TS7023。
const SETTINGS = createToken<{ readonly currency: string; readonly taxRate: number }>("settings");
@Global()
@Module({
  providers: [{ provide: SETTINGS, useFactory: () => ({ currency: "CNY", taxRate: 0.06 }) }],
  exports: [SETTINGS],
})
class GlobalFactoryModule {}
void GlobalFactoryModule;

// 校验强类型 Config<T> 与派生子类 AppConfig。
interface AppConfigValues {
  readonly http: {
    readonly port: number;
    readonly timeout: number;
  };
  readonly db: {
    readonly pool?: {
      readonly max: number;
    };
  };
  readonly redis?: {
    readonly url?: string;
  } | null;
}

class AppConfig extends Config<AppConfigValues> {}

// 校验 Injected<TToken> 与 ResolvedToken<TToken> 类型推导。
class Consumer {
  constructor(
    readonly logger: Injected<typeof LOGGER>,
    readonly baseConfig: Config,
    readonly appConfig: AppConfig,
    readonly count: Injected<typeof COUNT>,
    readonly counter: Injected<typeof CounterService>,
    readonly paramSvc: Injected<typeof ParameterizedService>,
    readonly raw: Injected<typeof RAW_SYMBOL>,
  ) {
    const _l: Logger = logger;
    const _c: Config = baseConfig;
    const _ac: AppConfig = appConfig;
    const _n: number = count;
    const _s: CounterService = counter;
    const _p: ParameterizedService = paramSvc;
    const _r: unknown = raw;
    // @ts-expect-error Injected<typeof COUNT> 解析为 number，不能赋给 string。
    const _bad: string = count;
    void [_l, _c, _ac, _n, _s, _p, _r, _bad, RAW_SYMBOL];
  }
}
type ResolvedCount = ResolvedToken<typeof COUNT>;
const resolvedCount: ResolvedCount = 123;
// @ts-expect-error Injected 仅接受 InjectionToken。
type InvalidInjected = Injected<number>;

// 校验 Config<T> 编译期路径检查、values 直接访问、getOrThrow 收窄与 app.get(Config) 协变兼容。
const typedCfg = new AppConfig({
  http: { port: 3000, timeout: 15_000 },
  db: { pool: { max: 10 } },
});
const portDirect: number = typedCfg.values.http.port;
const timeoutByPath: number = typedCfg.get("http.timeout");
const maxPool: number | undefined = typedCfg.get("db.pool.max");
const redisUrl: string | undefined = typedCfg.get("redis.url");
const requiredRedisUrl: string = typedCfg.getOrThrow("redis.url");
// @ts-expect-error 中间段为 null 时运行时返回 undefined，不能当成 string | null（忽略 undefined）
const _unsoundNull: string | null = typedCfg.get("redis.url");
// @ts-expect-error 不存在的路径必须在编译期报错。
typedCfg.get("http.nonExistent");
// @ts-expect-error 类型不匹配必须在编译期报错。
const _badPort: string = typedCfg.get("http.port");
// @ts-expect-error 类 Token 的 useValue 必须兼容类类型。
defineModule({ providers: [{ provide: CounterService, useValue: "not-a-service" }] });

// H07: createApp 直接传模块对象字面量同 defineModule 校验，且校验原始工厂的 inject 参数与返回值。
createApp({ providers: [{ provide: COUNT, useValue: 1 }] });
createApp({
  providers: [
    { provide: NAME, useValue: "sunx" },
    { provide: COUNT, inject: [NAME], useFactory: (s: string) => s.length },
  ],
});
createApp({
  providers: [
    {
      provide: COUNT,
      inject: [{ token: NAME, optional: true }],
      useFactory: (s: string | undefined) => s?.length ?? 0,
    },
  ],
});
// @ts-expect-error H07: createApp 对象字面量拒绝 token<number> 绑定 string。
createApp({ providers: [{ provide: COUNT, useValue: "bad" }] });
// @ts-expect-error H07: 原始工厂 inject 参数类型与 useFactory 形参不匹配。
createApp({ providers: [{ provide: COUNT, inject: [NAME], useFactory: (n: number) => n }] });
// @ts-expect-error H07: 原始工厂返回值类型与 provide Token 不匹配。
createApp({ providers: [{ provide: COUNT, inject: [NAME], useFactory: (s: string) => s }] });
createApp({
  providers: [
    {
      provide: COUNT,
      inject: [{ token: NAME, optional: true }],
      // @ts-expect-error H07: 原始工厂可选依赖必须接受 undefined。
      useFactory: (s: string) => s.length,
    },
  ],
});
// @ts-expect-error H07: 省略 inject 时原始工厂不得声明必填形参。
createApp({ providers: [{ provide: COUNT, useFactory: (missing: number) => missing }] });
createApp({
  // @ts-expect-error H07: 显式 inject: undefined 同等走无注入约束，不得声明必填形参。
  providers: [{ provide: COUNT, inject: undefined, useFactory: (missing: number) => missing }],
});
defineModule({
  // @ts-expect-error H07: defineModule 中显式 inject: undefined 同样拒绝必填形参。
  providers: [{ provide: COUNT, inject: undefined, useFactory: (missing: number) => missing }],
});
// H07: 无注入与显式 inject: undefined 均保留合法默认参数写法（TS 无法静态区分可选与默认值，运行期由 Function.length 区分）。
createApp({
  providers: [
    { provide: COUNT, inject: undefined, useFactory: (fallback = 42) => fallback },
    {
      provide: COUNT,
      inject: [{ token: NAME, optional: true }],
      useFactory: (opt?: string) => (opt ? opt.length : 0),
    },
  ],
});
// @ts-expect-error H07: defineModule 同样校验原始工厂 inject 参数类型。
defineModule({ providers: [{ provide: COUNT, inject: [NAME], useFactory: (n: number) => n }] });

// H07: 保持 ModuleClass、动态模块、显式泛型与 provideFactory 等正常用法。
@Module({ providers: [{ provide: COUNT, useValue: 7 }] })
class ValidClassModule {}
createApp(ValidClassModule);
createApp<AppConfig>(ValidClassModule);
createApp({ module: ValidClassModule, providers: [{ provide: NAME, useValue: "dyn" }] });

// M09: 带构造参数的 @Module 类在 createApp 与 imports 中保持完全兼容，不得误伤装饰器。
@Module({ providers: [{ provide: COUNT, useValue: 9 }] })
class ReportsModule {
  constructor(public name: string) {}
}
createApp(ReportsModule);
defineModule({ imports: [ReportsModule] });

// 校验 provideFactory 自动推导 inject（含可选依赖）与返回类型校验
const typedFactory = provideFactory({
  provide: COUNT,
  inject: [AppConfig, { token: NAME, optional: true }] as const,
  useFactory: (cfg, name) => {
    const _port: number = cfg.values.http.port;
    const _optName: string | undefined = name;
    void [_port, _optName];
    return cfg.values.http.port;
  },
});

interface MyEvents {
  readonly "order.paid": { readonly orderId: string };
}

declare const appSchema: StandardSchemaV1<unknown, AppConfigValues>;
async function checkLoaderTypes() {
  const loaded = await loadConfig({ schema: appSchema, as: AppConfig });
  const _cfg: AppConfig = loaded.config;
  const _port: number = loaded.config.values.http.port;
  const app = createApp(valid, {
    config: { schema: appSchema, as: AppConfig },
    events: createEventBus<MyEvents>(),
  });
  const _appCfg: AppConfig = app.config;
  const _appPort: number = app.config.values.http.port;
  app.events.on("order.paid", (payload) => {
    const _id: string = payload.orderId;
    void _id;
  });
  // @ts-expect-error 显式类型参数不能把 LOGGER 当成 number。
  app.resolve<number>(LOGGER);
  // @ts-expect-error 不能将类型化 Token 降级为普通 Symbol 来绕过校验。
  app.get<string>(COUNT);
  const _base: Config = app.get(Config);
  const _sub: AppConfig = app.get(AppConfig);
  const _modCfg: Config = app.module(valid).get(Config);
  const _scopeCfg: Promise<Config> = app.createScope().resolve(Config);
  const _injectedCfg = () => {
    const c: Config = inject(Config);
    return c;
  };
  void [
    _cfg,
    _port,
    _appCfg,
    _appPort,
    _base,
    _sub,
    _modCfg,
    _scopeCfg,
    _injectedCfg,
    _unsoundNull,
    typedFactory,
  ];
}

const disposableApp: AsyncDisposable = createApp(valid, { config: typedCfg });
const disposableScopeCheck = (app: ReturnType<typeof createApp>): AsyncDisposable =>
  app.createScope();

void [
  valid,
  InvalidModule,
  Consumer,
  resolvedCount,
  portDirect,
  timeoutByPath,
  maxPool,
  redisUrl,
  requiredRedisUrl,
  _badPort,
  checkLoaderTypes,
  disposableApp,
  disposableScopeCheck,
];
export type { InvalidInjected };
