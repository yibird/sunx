import { expect, test } from "bun:test";
import { HttpError, HttpStatus, HttpStatusText } from "../index.ts";

test("HttpStatus exposes frozen, standard IANA status codes", () => {
  expect(Object.isFrozen(HttpStatus)).toBe(true);
  expect(HttpStatus.OK).toBe(200);
  expect(HttpStatus.CREATED).toBe(201);
  expect(HttpStatus.NO_CONTENT).toBe(204);
  expect(HttpStatus.NOT_MODIFIED).toBe(304);
  expect(HttpStatus.BAD_REQUEST).toBe(400);
  expect(HttpStatus.NOT_FOUND).toBe(404);
  expect(HttpStatus.IM_A_TEAPOT).toBe(418);
  expect(HttpStatus.TOO_MANY_REQUESTS).toBe(429);
  expect(HttpStatus.INTERNAL_SERVER_ERROR).toBe(500);
  expect(HttpStatus.SERVICE_UNAVAILABLE).toBe(503);
  expect(HttpStatus.NETWORK_AUTHENTICATION_REQUIRED).toBe(511);

  expect(HttpStatus.PAYLOAD_TOO_LARGE).toBe(HttpStatus.CONTENT_TOO_LARGE);
  expect(HttpStatus.UNPROCESSABLE_ENTITY).toBe(HttpStatus.UNPROCESSABLE_CONTENT);
  for (const code of Object.values(HttpStatus)) {
    expect(Number.isInteger(code)).toBe(true);
    expect(code).toBeGreaterThanOrEqual(100);
    expect(code).toBeLessThanOrEqual(599);
  }
});

test("HttpStatusText covers every standard code with RFC reason phrases", () => {
  expect(Object.isFrozen(HttpStatusText)).toBe(true);
  expect(HttpStatusText[HttpStatus.OK]).toBe("OK");
  expect(HttpStatusText[HttpStatus.NOT_FOUND]).toBe("Not Found");
  expect(HttpStatusText[HttpStatus.CONTENT_TOO_LARGE]).toBe("Content Too Large");
  expect(HttpStatusText[HttpStatus.UNPROCESSABLE_CONTENT]).toBe("Unprocessable Content");
  expect(HttpStatusText[HttpStatus.IM_A_TEAPOT]).toBe("I'm a Teapot");
  expect(HttpStatusText[HttpStatus.BAD_GATEWAY]).toBe("Bad Gateway");
  for (const code of new Set(Object.values(HttpStatus))) {
    expect(typeof HttpStatusText[code]).toBe("string");
  }
});

test("HttpStatus values can be used directly with HttpError", () => {
  const error = new HttpError(HttpStatus.NOT_FOUND);
  expect(error.status).toBe(404);
  expect(error.message).toBe("Not Found");
  expect(new HttpError(HttpStatus.UNPROCESSABLE_CONTENT).message).toBe("Unprocessable Content");
  expect(new HttpError(499).message).toBe("Request Error");
  expect(new HttpError(599).message).toBe("Server Error");
});
