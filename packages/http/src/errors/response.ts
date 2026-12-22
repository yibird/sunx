// @sunxjs/transform-ignore
const JSON_CT = "application/json; charset=utf-8";

export function jsonErrorResponse(
  status: number,
  body: string,
  headers?: Bun.HeadersInit,
): Response {
  if (headers === undefined) {
    const response = new Response(body, { status });
    response.headers.set("content-type", JSON_CT);
    return response;
  }
  const merged = new Headers(headers);
  if (!merged.has("content-type")) merged.set("content-type", JSON_CT);
  return new Response(body, { status, headers: merged });
}

export const notFound = () => jsonErrorResponse(404, '{"statusCode":404,"message":"Not Found"}');
export const fallback500 = () =>
  jsonErrorResponse(500, '{"statusCode":500,"message":"Internal Server Error"}');

/** Preformatted 503 response returned when rejecting requests during graceful drain. */
export const unavailable = () =>
  new Response("Service Unavailable", {
    status: 503,
    headers: { connection: "close", "retry-after": "1" },
  });
