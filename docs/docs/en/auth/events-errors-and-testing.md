# Events, Errors & Testing

## 1. Error Hierarchy (`AuthError`)

| Error Class | HTTP / RPC | `reason` / Meaning |
|---|---|---|
| `AuthError` | — | Base auth domain error |
| `AuthConfigurationError` | 500 | Invalid config, pure-JWT kickout, missing `HttpAuthMiddleware` |
| `AuthUnauthenticatedError` | 401 / `unauthenticated` | `reason`: `"not_logged_in" \| "invalid_token" \| "expired" \| "inactive" \| "kicked" \| "replaced"` |
| `AuthForbiddenError` | 403 / `permission_denied` | `reason`: `"missing_role" \| "missing_permission" \| "policy_denied"` |
| `AuthCryptoError` | 500 | Password/crypto error |
| `AuthStoreError` | 503 / `unavailable` | Store I/O failure (`store`, `operation`) |
| `AuthClosedError` | 503 / `unavailable` | Operation on closed service/store |

## 2. Audit Events (`AUTH_EVENTS`)

Frozen, token-free payloads emitted on `@sunxjs/core` `EVENT_BUS`:
`auth.session.loggedIn`, `auth.session.loggedOut`, `auth.session.kicked`, `auth.session.replaced`, `auth.session.renewed`, `auth.token.rejected`, `auth.authz.denied`, `auth.store.failed`.

## 3. Deterministic Testing (`@sunxjs/auth/testing`)

```ts
import { expect, test } from "bun:test";
import { AuthUnauthenticatedError } from "@sunxjs/auth";
import { RedisAuthStore } from "@sunxjs/auth/redis";
import { createFakeRedisAuthClient, createTestAuth, verifyAuthStoreContract } from "@sunxjs/auth/testing";
import { userAuth } from "./auth.ts";

test("sliding activeTimeout and inactive rejection", async () => {
  const harness = createTestAuth({
    auth: userAuth,
    ttl: 60 * 60 * 1000,
    activeTimeout: 10 * 60 * 1000,
    renewThrottle: 2 * 60 * 1000,
  });
  try {
    const { token } = await harness.service.login("u-1", { data: { tenantId: "t-1" } });
    harness.advanceTime(5 * 60_000);
    expect((await harness.service.verifyDetailed(token)).renewed).toBe(true);

    harness.advanceTime(11 * 60_000);
    const err = await harness.service.verify(token).catch((e) => e);
    expect(err).toBeInstanceOf(AuthUnauthenticatedError);
    expect((err as AuthUnauthenticatedError).reason).toBe("inactive");
  } finally {
    await harness.service.close();
  }
});

test("RedisAuthStore contract", async () => {
  await verifyAuthStoreContract((clock) =>
    new RedisAuthStore({ client: createFakeRedisAuthClient(clock), ownsClient: true, clock }),
  );
});
```
