# @sunxjs/http-basic-auth

## 0.0.6

### Patch Changes

- Updated dependencies
  - @sunxjs/http@0.0.6

## 0.0.5

### Patch Changes

- 02bd02b: Preserve validated undefined values and distinguish optional schemas from raw input. Reject unknown route options, mismatched metadata and invalid async or decorated results. Explicitly validated responses now use the selected Standard Schema input type.
  
  Middleware callbacks now check context and continuation variance. Use `HttpMiddleware<true>` for synchronous middleware, `<boolean>` for dynamic flags and `RegisteredMiddleware` for mixed object lists. First-party middleware declarations reflect their actual execution modes.
- Updated dependencies [02bd02b]
  - @sunxjs/http@0.0.5

## 0.0.4

### Patch Changes

- Updated dependencies
  - @sunxjs/http@0.0.4

## 0.0.3

### Patch Changes

- @sunxjs/http@0.0.3
