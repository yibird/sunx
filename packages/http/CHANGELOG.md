# @sunxjs/http

## 0.0.5

### Patch Changes

- 02bd02b: Preserve validated undefined values and distinguish optional schemas from raw input. Reject unknown route options, mismatched metadata and invalid async or decorated results. Explicitly validated responses now use the selected Standard Schema input type.
  
  Middleware callbacks now check context and continuation variance. Use `HttpMiddleware<true>` for synchronous middleware, `<boolean>` for dynamic flags and `RegisteredMiddleware` for mixed object lists. First-party middleware declarations reflect their actual execution modes.
- @sunxjs/core@0.0.5

## 0.0.4

### Patch Changes

- Add internal type guards and consolidated promise/object helpers in `@sunxjs/core/internal`, adopt them across workspace packages, and optimize `@sunxjs/http` request dispatch, middleware invocation (`canElideThis`), and async settlement hot paths.
- Updated dependencies
  - @sunxjs/core@0.0.4

## 0.0.3

### Patch Changes

- Updated dependencies [3c468c7]
  - @sunxjs/core@0.0.3

## 0.0.2

### Patch Changes

- Updated dependencies
  - @sunxjs/core@0.0.2
