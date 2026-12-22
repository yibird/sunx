import { expect, test } from "bun:test";
import * as core from "../../index.ts";
import * as internal from "../../internal.ts";
import type { DynamicModule } from "../../index.ts";
import {
  errorMessage,
  formatTokenName,
  isNonArrayObject,
  isNonNegativeFinite,
  isNonNegativeInteger,
  isNonNullObject,
  isPlainObject,
  isPositiveFinite,
  isPositiveInteger,
  isRecord,
  isTokenLike,
  moduleLabel,
} from "../../internal.ts";
import { isToken } from "../../src/token.ts";

test("internal helpers stay out of the package root", () => {
  for (const name of Object.keys(internal)) expect(Object.hasOwn(core, name)).toBe(false);
});

test("object guards distinguish arrays, instances and objects with no prototype", () => {
  class Example {}
  for (const [input, object, record, plain] of [
    [null, false, false, false],
    [undefined, false, false, false],
    ["", false, false, false],
    [() => {}, false, false, false],
    [[], true, false, false],
    [new Date(), true, true, false],
    [new Map(), true, true, false],
    [new Example(), true, true, false],
    [{}, true, true, true],
    [Object.create(null), true, true, true],
  ] as const) {
    expect(isNonNullObject(input)).toBe(object);
    expect(isRecord(input)).toBe(record);
    expect(isNonArrayObject(input)).toBe(record);
    expect(isPlainObject(input)).toBe(plain);
  }
});

test("numeric guards distinguish zero and fractions without coercing inputs", () => {
  for (const value of ["1", null, NaN, Infinity, -Infinity, -1]) {
    expect(isPositiveFinite(value)).toBe(false);
    expect(isNonNegativeFinite(value)).toBe(false);
    expect(isPositiveInteger(value)).toBe(false);
    expect(isNonNegativeInteger(value)).toBe(false);
  }
  for (const value of [0, -0, 0.5, 1]) {
    expect(isPositiveFinite(value)).toBe(value > 0);
    expect(isNonNegativeFinite(value)).toBe(true);
    expect(isPositiveInteger(value)).toBe(value === 1);
    expect(isNonNegativeInteger(value)).toBe(value !== 0.5);
  }
});

test("token shape checks do not replace constructor validation", () => {
  const factory = () => ({});
  expect(isTokenLike(factory)).toBe(true);
  expect(isToken(factory)).toBe(false);
  expect(isTokenLike(Symbol())).toBe(true);
  expect(isTokenLike("")).toBe(true);
  expect(isTokenLike({})).toBe(false);
});

test("DI diagnostics retain the caller's anonymous class and symbol conventions", () => {
  class Service {}
  expect(formatTokenName(Service)).toBe("Service");
  expect(formatTokenName("service")).toBe("service");
  expect(formatTokenName(class {})).toBe("<anonymous class>");
  expect(formatTokenName(class {}, { anonymousClass: "<anonymous>" })).toBe("<anonymous>");
  expect(formatTokenName(Symbol(""))).toBe("Symbol()");
  expect(formatTokenName(Symbol(""), { preserveEmptyDescription: true })).toBe("");
  expect(formatTokenName(Symbol(), { preserveEmptyDescription: true })).toBe("Symbol()");
  const dynamic: DynamicModule = { module: Service };
  expect(moduleLabel(dynamic)).toBe("Service");
  expect(moduleLabel({ ...dynamic, name: "wrapper" })).toBe("wrapper");
  expect(moduleLabel(undefined)).toBe("<anonymous>");
});

test("error messages preserve empty strings and propagate conversion errors", () => {
  expect(errorMessage(new Error(""))).toBe("");
  expect(errorMessage(new TypeError("bad input"))).toBe("bad input");
  expect(errorMessage(null)).toBe("null");
  expect(errorMessage(Symbol("reason"))).toBe("Symbol(reason)");
  expect(() => errorMessage(Object.create(null))).toThrow(TypeError);
});
