import { expect, test } from "bun:test";
import * as core from "../../index.ts";
import * as internal from "../../internal.ts";
import type { DynamicModule } from "../../index.ts";
import {
  errorMessage,
  formatTokenName,
  isArray,
  isArrayBuffer,
  isBigInt,
  isBoolean,
  isDate,
  isDefined,
  isError,
  isFiniteNumber,
  isFunc,
  isMap,
  isNonArrayObject,
  isNonEmptyString,
  isNonNegativeFinite,
  isNonNegativeInteger,
  isNull,
  isNullish,
  isNumber,
  isObject,
  isPlainObject,
  isPositiveFinite,
  isPositiveInteger,
  isPromise,
  isRecord,
  isRegExp,
  isSet,
  isString,
  isSymbol,
  isTokenLike,
  isUint8Array,
  isUndefined,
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
    expect(isObject(input)).toBe(object);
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

test("primitive and nullish type guards narrow accurately", () => {
  expect(isString("")).toBe(true);
  expect(isString("sunx")).toBe(true);
  expect(isString(1)).toBe(false);

  expect(isNonEmptyString("sunx")).toBe(true);
  expect(isNonEmptyString("")).toBe(false);
  expect(isNonEmptyString(1)).toBe(false);

  expect(isNumber(0)).toBe(true);
  expect(isNumber(NaN)).toBe(true);
  expect(isNumber(Infinity)).toBe(true);
  expect(isNumber("1")).toBe(false);

  expect(isFiniteNumber(0)).toBe(true);
  expect(isFiniteNumber(-1.5)).toBe(true);
  expect(isFiniteNumber(NaN)).toBe(false);
  expect(isFiniteNumber(Infinity)).toBe(false);
  expect(isFiniteNumber(-Infinity)).toBe(false);
  expect(isFiniteNumber("1")).toBe(false);

  expect(isBoolean(true)).toBe(true);
  expect(isBoolean(false)).toBe(true);
  expect(isBoolean(0)).toBe(false);

  expect(isBigInt(1n)).toBe(true);
  expect(isBigInt(1)).toBe(false);

  expect(isSymbol(Symbol("x"))).toBe(true);
  expect(isSymbol("x")).toBe(false);

  expect(isUndefined(undefined)).toBe(true);
  expect(isUndefined(null)).toBe(false);

  expect(isNull(null)).toBe(true);
  expect(isNull(undefined)).toBe(false);

  expect(isNullish(null)).toBe(true);
  expect(isNullish(undefined)).toBe(true);
  expect(isNullish(false)).toBe(false);
  expect(isNullish("")).toBe(false);
  expect(isNullish(0)).toBe(false);

  const defined: number[] = [1, undefined, 2, undefined].filter(isDefined);
  expect(defined).toEqual([1, 2]);
  expect(isDefined(null)).toBe(true);
  expect(isDefined(undefined)).toBe(false);
});

test("function, object, and built-in instance guards distinguish runtime types", () => {
  const fn = () => {};
  expect(isFunc(fn)).toBe(true);
  expect(isFunc(class {})).toBe(true);
  expect(isFunc({})).toBe(false);

  expect(isObject({})).toBe(true);
  expect(isObject(Object.create(null))).toBe(true);
  expect(isObject([])).toBe(true);
  expect(isObject(null)).toBe(false);
  expect(isObject(fn)).toBe(false);

  expect(isArray([])).toBe(true);
  expect(isArray({})).toBe(false);

  expect(isError(new Error("boom"))).toBe(true);
  expect(isError(new TypeError("bad"))).toBe(true);
  expect(isError({ message: "boom" })).toBe(false);

  expect(isDate(new Date())).toBe(true);
  expect(isDate(Date.now())).toBe(false);

  expect(isRegExp(/abc/)).toBe(true);
  expect(isRegExp("/abc/")).toBe(false);

  expect(isMap(new Map())).toBe(true);
  expect(isMap(new Set())).toBe(false);

  expect(isSet(new Set())).toBe(true);
  expect(isSet(new Map())).toBe(false);

  expect(isPromise(Promise.resolve(1))).toBe(true);
  expect(isPromise({ then() {} })).toBe(false);
  expect(isPromise(null)).toBe(false);

  expect(isUint8Array(new Uint8Array(2))).toBe(true);
  expect(isUint8Array(new ArrayBuffer(2))).toBe(false);

  expect(isArrayBuffer(new ArrayBuffer(2))).toBe(true);
  expect(isArrayBuffer(new Uint8Array(2))).toBe(false);
});
