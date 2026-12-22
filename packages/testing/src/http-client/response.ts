import { TestingAssertionError } from "../errors.ts";
import { type ParsedSetCookie, parseSetCookieLine, getSetCookieLines } from "./cookies.ts";
import { previewBody } from "./assertions.ts";

/** 封装后的缓冲 HTTP 响应对象（可多次读取 `text` / `json()` / `body`）。 */
export interface TestResponse {
  readonly status: number;
  readonly statusText: string;
  readonly ok: boolean;
  readonly headers: Headers;
  readonly raw: Response;
  readonly text: string;
  readonly body: Uint8Array;
  readonly cookies: readonly ParsedSetCookie[];
  json<T = any>(): T;
}

export async function bufferResponse(raw: Response): Promise<TestResponse> {
  const arrayBuffer = await raw.arrayBuffer();
  const body = new Uint8Array(arrayBuffer);
  const text = new TextDecoder().decode(body);
  const cookies: ParsedSetCookie[] = [];
  for (const line of getSetCookieLines(raw.headers)) {
    const parsed = parseSetCookieLine(line);
    if (parsed) cookies.push(parsed);
  }
  let hasParsedJson = false;
  let parsedJson: unknown;
  const json = <T = any>(): T => {
    if (!hasParsedJson) {
      try {
        parsedJson = text.length === 0 ? undefined : JSON.parse(text);
      } catch (cause) {
        throw new TestingAssertionError(
          `Expected valid JSON response body (status ${raw.status}), received: ${previewBody(text)}`,
          { cause, expected: "valid JSON", actual: previewBody(text) },
        );
      }
      hasParsedJson = true;
    }
    return parsedJson as T;
  };
  return {
    status: raw.status,
    statusText: raw.statusText,
    ok: raw.ok,
    headers: raw.headers,
    raw,
    text,
    body,
    cookies,
    json,
  };
}
