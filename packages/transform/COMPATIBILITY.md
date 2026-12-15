# `@sunxjs/transform` Compatibility & Public API Contract

> Status: **pre-1.0**

## Supported Public Entrypoints

Only entrypoints declared in `package.json` `exports` are part of the supported public API:

- `@sunxjs/transform`: `createTransformPlugin`, `transformSource`, `TransformOptions`
- `@sunxjs/transform/preload`: zero-config preload entrypoint for `bun --preload @sunxjs/transform/preload` and `bunfig.toml`

Deep imports under `src/` are internal and unsupported.

## Metadata Protocol Stability

`@sunxjs/transform` emits constructor dependency metadata onto `Symbol.for("sunx:deps")` following protocol version `1` shared with `@sunxjs/core`. Changing the symbol key or breaking the v1 record schema is treated as a breaking change.

## Runtime & Peer Baseline

- Bun runtime (`Bun.plugin` / `Bun.build` plugin API)
- Optional peer dependencies: `@types/bun >= 1.4.3`, `typescript >= 5.0.0`
- Build/preload-only runtime dependency: `oxc-parser` (intended to be installed under `devDependencies`)
