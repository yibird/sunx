import { describe, expect, it } from "bun:test";
import * as rootApi from "../index.ts";
import * as graphqlApi from "../src/graphql.ts";
import * as httpApi from "../src/http/index.ts";
import * as rpcApi from "../src/rpc/index.ts";
import * as redisApi from "../src/stores/redis/index.ts";
import * as testingApi from "../src/testing/contracts.ts";

describe("@sunxjs/auth public API contract", () => {
  it("exports exact expected runtime symbols from root entry without default export", () => {
    expect("default" in rootApi).toBe(false);
    expect(Object.keys(rootApi).sort()).toEqual(
      [
        "AUTH_EVENTS",
        "AuthClosedError",
        "AuthConfigurationError",
        "AuthCryptoError",
        "AuthError",
        "AuthForbiddenError",
        "AuthModule",
        "AuthService",
        "AuthStoreError",
        "AuthUnauthenticatedError",
        "CacheAuthStore",
        "DEFAULT_AUTH",
        "MemoryAuthStore",
        "createAuthService",
        "decodeJwtHeader",
        "decodeJwtPayload",
        "defineAuth",
        "definePolicy",
        "evaluatePermissions",
        "evaluateRoles",
        "generateOpaqueToken",
        "getCurrentSession",
        "hashPassword",
        "matchPermission",
        "needsPasswordRehash",
        "requireCurrentSession",
        "runWithAuthContext",
        "sha256Base64Url",
        "sha256Hex",
        "signJwt",
        "systemAuthClock",
        "timingSafeEqualBytes",
        "timingSafeEqualString",
        "verifyJwt",
        "verifyPassword",
      ].sort(),
    );
  });

  it("root entry does not expose or import optional subpaths (./http, ./rpc, ./graphql, ./redis, ./testing)", async () => {
    const root = rootApi as Record<string, unknown>;
    expect(root.httpAuth).toBeUndefined();
    expect(root.HttpAuthModule).toBeUndefined();
    expect(root.rpcAuth).toBeUndefined();
    expect(root.createGraphQLAuth).toBeUndefined();
    expect(root.RedisAuthStore).toBeUndefined();
    expect(root.verifyAuthStoreContract).toBeUndefined();

    const indexSource = await Bun.file(new URL("../index.ts", import.meta.url)).text();
    expect(indexSource).not.toContain("./src/http");
    expect(indexSource).not.toContain("./src/rpc");
    expect(indexSource).not.toContain("./src/graphql");
    expect(indexSource).not.toContain("./src/stores/redis");
    expect(indexSource).not.toContain("./src/testing/contracts");
  });

  it("exports exact expected runtime symbols from optional subpath entries", () => {
    expect("default" in httpApi).toBe(false);
    expect(Object.keys(httpApi).sort()).toEqual(
      [
        "HTTP_AUTH_OPTIONS",
        "HttpAuthMiddleware",
        "HttpAuthModule",
        "Public",
        "RequireAuth",
        "RequirePermissions",
        "RequireRoles",
        "UsePolicy",
        "authErrorToHttp",
        "createHttpAuth",
        "extractHttpToken",
        "getHttpAuthMiddlewareToken",
        "getHttpAuthRouteMetadata",
        "getHttpSession",
        "httpAuth",
        "requireHttpSession",
      ].sort(),
    );

    expect("default" in rpcApi).toBe(false);
    expect(Object.keys(rpcApi).sort()).toEqual(
      [
        "RPC_AUTH_META_FIELD",
        "authErrorToRpc",
        "createRpcAuth",
        "getRpcSession",
        "requireRpcSession",
        "rpcAuth",
        "rpcAuthMeta",
      ].sort(),
    );

    expect("default" in graphqlApi).toBe(false);
    expect(Object.keys(graphqlApi).sort()).toEqual(
      [
        "authErrorToGraphQL",
        "createGraphQLAuth",
        "getGraphQLSession",
        "requireGraphQLSession",
      ].sort(),
    );

    expect("default" in redisApi).toBe(false);
    expect(Object.keys(redisApi).sort()).toEqual(
      ["DELETE_SESSION_LUA", "RedisAuthStore", "SET_SESSION_LUA"].sort(),
    );

    expect("default" in testingApi).toBe(false);
    expect(Object.keys(testingApi).sort()).toEqual(
      ["createFakeRedisAuthClient", "createTestAuth", "verifyAuthStoreContract"].sort(),
    );
  });

  it("preserves AuthError hierarchy and AUTH_EVENTS invariants", () => {
    expect(Object.isFrozen(rootApi.AUTH_EVENTS)).toBe(true);
    const events = Object.values(rootApi.AUTH_EVENTS);
    expect(new Set(events).size).toBe(events.length);
    for (const evt of events) {
      expect(evt).toMatch(/^auth\.[a-zA-Z]+\.[a-zA-Z]+$/);
    }

    const kicked = new rootApi.AuthUnauthenticatedError("kicked", { realm: "admin" });
    expect(kicked.name).toBe("AuthUnauthenticatedError");
    expect(kicked).toBeInstanceOf(rootApi.AuthError);
    expect(kicked.reason).toBe("kicked");
    expect(kicked.realm).toBe("admin");

    const forbidden = new rootApi.AuthForbiddenError("missing_permission", {
      realm: "user",
      missingPermissions: ["order:write"],
    });
    expect(forbidden.name).toBe("AuthForbiddenError");
    expect(forbidden).toBeInstanceOf(rootApi.AuthError);
    expect(forbidden.missingPermissions).toEqual(["order:write"]);
  });
});
