import { createHttpClient, type HttpClientOptions } from "@sunxjs/http/client";
import { todosContract } from "../shared/contract.ts";

export function createTodoApiClient(options: HttpClientOptions) {
  return createHttpClient(todosContract, options);
}
