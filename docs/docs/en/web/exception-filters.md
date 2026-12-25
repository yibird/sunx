# Exception Filters

Every unhandled error in an HTTP application—whether thrown from a route handler, input validation, middleware, or a request timeout—flows through a single fail-safe exception pipeline. `@sunxjs/http` pairs a typed `HttpError` hierarchy with a DI-injectable `ErrorFilter` class to produce deterministic error responses without extra decorators or reflection metadata.

---

## Record the final status

`ErrorFilter` decides the error response. When forwarding headers from an `HttpError`, use `error.toHeaders()` for a writable copy accepted by `ResponseInit`.

Code after `await next()` may not run if downstream middleware throws. To record the outcome without mapping errors yourself, use:

```ts
import { HttpModule } from "@sunxjs/http";

HttpModule.forRoot({
  onSettled({ method, route, status, durationMs, aborted, requestId }) {
    console.info({ method, route, status, durationMs, aborted, requestId });
  },
});
```

Both injection and live HTTP notify at most once per dispatch. `route` is the matched template or `undefined`; `requestId` comes from the final response's `X-Request-Id`. If the client cancels first, `aborted` is `true` and `status` is `null`. A request timeout reports the mapped status (504 by default). The hook receives a frozen snapshot. The framework does not await its Promise, stream completion or socket delivery.

Route collisions occur at startup, outside the request filter. `Route collision` identifies both controllers, handlers and module names. Give modules distinct `name` values if they generate identically named controllers. `/users/:id` and `/users/:userId` still collide for the same HTTP method; change the path or remove the duplicate registration.

## Default exception pipeline

Errors raised inside a route execution chain are handled in three steps:

1. **Pass-through `Response`**: If the thrown value is already a standard Web `Response`, the default `ErrorFilter` returns it as is.
2. **Structured `HttpError`**: If the error is an `HttpError` (including the 9 status subclasses and `HttpValidationError`):
   - When `expose === false`, the injected `Logger` records the original error with `event: "http.error.hidden"`, and the client only receives the standard HTTP reason phrase (such as `"Internal Server Error"`) so stack traces and internal details never leak;
   - Only exposed errors include the original message and optional `details`. For these errors, `includeCode: true` also includes `code` when defined;
   - Both modes merge `error.headers`, so only set headers intended for clients.
3. **Unknown errors**: Any other thrown value (such as a plain `Error` or non-object value) is logged with `event: "http.error.unhandled"` and converted to a generic `500 Internal Server Error` JSON response.

```ts
import { HttpError, HttpStatus } from "@sunxjs/http";

// Build a custom status code with structured error metadata
throw new HttpError(HttpStatus.PAYMENT_REQUIRED, "Subscription expired", {
  code: "BILLING_REQUIRED",                                     // Emitted in JSON only when ErrorFilter enables includeCode: true
  details: { plan: "pro", expiredAt: "2026-01-01T00:00:00Z" },  // Optional JSON-serializable payload
  headers: { "x-billing-portal": "https://billing.example.com" }, // Merged into the error response headers
  expose: true,                                                 // Controls whether message is exposed to clients (default true)
  cause: originalError,                                         // Preserves error chaining for server logs
});
```

### `HttpErrorOptions` reference

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `code` | `string \| undefined` | `undefined` | Custom domain error code (included in JSON when `ErrorFilterOptions.includeCode` is `true`) |
| `details` | `unknown` | `undefined` | Structured error details serialized verbatim as `details` |
| `headers` | `Bun.HeadersInit \| undefined` | `undefined` | Extra HTTP headers merged onto the error response (auto-adds `application/json; charset=utf-8` when absent) |
| `expose` | `boolean` | `true` (`false` for `InternalServerError`) | When `false`, log the error and return only `statusCode` and the standard `message`, without `details` or `code` |
| `cause` | `unknown` | `undefined` | Underlying error passed to the standard `Error` constructor |

:::info Valid status code range

`HttpError` requires `status` to be an integer between `400` and `599`. Passing any value outside that range throws a `RangeError`.

:::

---

## HTTP Status Codes (`HttpStatus` and `HttpStatusText`)

`@sunxjs/http` exports the complete IANA status code map `HttpStatus` and RFC reason phrases `HttpStatusText` (keeping both `CONTENT_TOO_LARGE` / `PAYLOAD_TOO_LARGE` for 413 and `UNPROCESSABLE_CONTENT` / `UNPROCESSABLE_ENTITY` for 422).

:::info `@sunxjs/http` Error Hierarchy

`@sunxjs/http` separates runtime HTTP errors from startup definition errors via typed exception classes:

- `HttpError` (plus 9 status subclasses): exposes `status`, `expose`, `details`, `headers`, and optional application-defined `code?: string`
- `HttpValidationError`: extends `HttpError` (`status: 400`) with normalized `issues`
- `HttpDefinitionError`: startup/definition errors (route collisions, invalid cookie prefixes, bad wiring)
- `HttpShutdownTimeoutError`: HTTP drain timeout error (`phase`, `timeout`)

See [Errors, Events & Logs](/en/reference/conventions) for the full cross-package map.

:::

---

## Built-in HTTP error subclasses

`@sunxjs/http` exports 9 convenience subclasses for common HTTP statuses plus `HttpValidationError` for input validation failures:

| Error class | Status | Default `expose` | Typical use case |
| --- | --- | --- | --- |
| `BadRequestError` | `400` | `true` | Malformed syntax or failed request precondition |
| `UnauthorizedError` | `401` | `true` | Missing, expired, or invalid authentication credentials |
| `ForbiddenError` | `403` | `true` | Authenticated caller lacks required role, permission, or policy |
| `NotFoundError` | `404` | `true` | Requested resource does not exist |
| `ConflictError` | `409` | `true` | Unique constraint or optimistic-concurrency conflict |
| `UnprocessableEntityError` | `422` | `true` | Syntactically valid input violates a domain rule |
| `TooManyRequestsError` | `429` | `true` | Rate limit or quota exceeded |
| `InternalServerError` | `500` | `false` | Internal failure (hides details from clients, logs server-side) |
| `ServiceUnavailableError` | `503` | `true` | Downstream dependency unavailable, draining, or maintenance |
| `HttpValidationError` | `400` | `true` | Route input validation failed; extends `HttpError` with `issues` and `details: { issues }` |

```ts
import {
  ConflictError,
  Controller,
  Get,
  InternalServerError,
  NotFoundError,
  Post,
  type HttpContext,
} from "@sunxjs/http";

@Controller("/users")
export class UsersController {
  @Get("/:id")
  findOne(ctx: HttpContext<{ readonly id: string }>) {
    if (ctx.params.id === "0") {
      // Returns 404 JSON: { statusCode: 404, message: "User not found" }
      throw new NotFoundError("User not found");
    }
    return { id: ctx.params.id };
  }

  @Post("/")
  create() {
    const emailTaken = true;
    if (emailTaken) {
      // Returns 409 with a custom error code and structured details
      throw new ConflictError("Email already registered", {
        code: "EMAIL_CONFLICT",
        details: { field: "email" },
      });
    }
    // expose defaults to false: clients see only "Internal Server Error" while logs capture the cause
    throw new InternalServerError("Database pool exhausted", {
      cause: new Error("ECONNREFUSED"),
    });
  }
}
```

---

## Custom DI-injectable `ErrorFilter`

To map domain errors, third-party errors, or `HttpValidationError` into a unified API envelope, extend `ErrorFilter` and override `handleError(error, ctx)`.

`ErrorFilter` is a standard `@sunxjs/core` class provider: inject `LOGGER`, metrics clients, or config services via `@Injectable(...)`, register it in `providers`, and mount it with `HttpModule.forRoot({ onError: GlobalErrorFilter })`.

```ts
import { Injectable, LOGGER, defineModule, type Logger } from "@sunxjs/core";
import {
  ErrorFilter,
  HttpModule,
  HttpStatus,
  HttpValidationError,
  type HttpContext,
} from "@sunxjs/http";

// Example domain exception
export class DomainError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly httpStatus: number = HttpStatus.UNPROCESSABLE_ENTITY,
  ) {
    super(message);
  }
}

@Injectable(LOGGER)
export class GlobalErrorFilter extends ErrorFilter {
  constructor(private readonly logger: Logger) {
    // Pass logger and enable includeCode so HttpError.code is emitted in JSON responses
    super(logger, { includeCode: true });
  }

  override handleError(error: unknown, ctx: HttpContext): Response | Promise<Response> {
    // 1. Map domain errors to your unified JSON envelope
    if (error instanceof DomainError) {
      this.logger.warn("Domain error", {
        code: error.code,
        path: ctx.path,
        method: ctx.method,
      });
      return ctx.json(
        {
          statusCode: error.httpStatus,
          code: error.code,
          message: error.message,
        },
        { status: error.httpStatus },
      );
    }

    // 2. Attach a custom code field to input validation errors
    if (error instanceof HttpValidationError) {
      return ctx.json(
        {
          statusCode: 400,
          code: "VALIDATION_ERROR",
          message: error.message,
          details: { issues: error.issues },
        },
        { status: 400 },
      );
    }

    // 3. Delegate all other errors to default behavior (preserves expose, headers, hidden 500s, logging)
    return super.handleError(error, ctx);
  }
}

const errorsModule = defineModule({
  name: "ErrorsModule",
  providers: [GlobalErrorFilter], // Must be registered in exactly one module across the dependency graph
});

export const AppModule = defineModule({
  name: "AppModule",
  imports: [
    errorsModule,
    HttpModule.forRoot({
      onError: GlobalErrorFilter, // Pass the ErrorFilter subclass itself (not an instance)
    }),
  ],
});
```

:::tip Why `handleError()` instead of `catch()`?

`@sunxjs/http` uses a single `ErrorFilter` extension point without an extra `@Catch()` reflection layer. The overridden method is named `handleError(error: unknown, ctx: HttpContext): Response | Promise<Response>` to avoid the reserved keyword and keep direct dispatch inside `HttpServer`.

:::

:::warning `onError` registration constraints

The class passed to `HttpModule.forRoot({ onError })` must extend `ErrorFilter` and be registered as a class provider in **exactly one** module in the application dependency graph. Missing registrations, duplicate registrations across modules, or non-`ErrorFilter` instances throw `HttpDefinitionError` at startup.

:::

---

## Fail-safe guarantees

`HttpServer` wraps every call to `ErrorFilter.handleError()` with three fail-safe protections:

1. **Non-`Response` return value**: Logs `event: "http.errorFilter.invalidResponse"` and degrades safely to `500 {"statusCode":500,"message":"Internal Server Error"}`.
2. **Error thrown inside `ErrorFilter`**: Logs `event: "http.errorFilter.failed"` with `method`, `path`, and the error object, and degrades safely to the generic `500` JSON response without crashing the process or hanging the connection.
3. **`CookieJar` mutations still commit**: Even when a request fails with an error, validation failure, or timeout, `#safeCookies` applies any cookies queued by middleware (such as `@sunxjs/auth/http` clearing an invalid cookie on `401` when `clearOnUnauthorized` is enabled) to the error response. If applying cookies itself throws, the server logs `event: "http.cookies.applyFailed"` and still returns the error response.

For middleware ordering, typed state keys, and the 16 standalone HTTP middleware packages, see [Middleware](/en/web/middleware-and-errors).
