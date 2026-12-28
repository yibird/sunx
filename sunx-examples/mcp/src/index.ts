import { defineModule, Injectable } from "@sunxjs/core";
import { HttpFactory, HttpModule } from "@sunxjs/http";
import { defineMcpServer, McpModule } from "@sunxjs/mcp";
import { z } from "zod";

@Injectable()
export class TicketService {
  readonly #tickets = new Map<string, { id: string; title: string }>([
    ["T-1", { id: "T-1", title: "Evaluate Sunx MCP" }],
  ]);
  list() {
    return [...this.#tickets.values()];
  }
  get(id: string) {
    return this.#tickets.get(id);
  }
  create(title: string) {
    const t = { id: `T-${this.#tickets.size + 1}`, title };
    this.#tickets.set(t.id, t);
    return t;
  }
}

export const TicketsMcp = defineMcpServer(
  { name: "TicketsMcp", inject: [TicketService] },
  (b, tickets) => {
    b.tool("list_tickets", { description: "List all support tickets" }, () => tickets.list());
    b.tool(
      "create_ticket",
      {
        description: "Create a support ticket",
        inputSchema: z.object({ title: z.string().min(1) }),
      },
      (args: { title: string }) => tickets.create(args.title),
    );
    b.resource("tickets://{id}", { mimeType: "application/json" }, (params) => {
      return tickets.get(params.id ?? "") ?? { error: "not found" };
    });
  },
);

export function createMcpApp() {
  const mod = defineModule({
    name: "TicketsMod",
    providers: [TicketService, TicketsMcp],
    exports: [TicketService, TicketsMcp],
  });
  return HttpFactory.create(
    defineModule({
      name: "McpDemoRoot",
      imports: [
        mod,
        HttpModule.forRoot({ logRoutes: false, banner: false, session: false }),
        McpModule.forRoot({
          path: "/mcp",
          serverInfo: { name: "sunx-tickets", version: "0.0.5" },
          modules: [mod],
        }),
      ],
    }),
    { logger: false },
  );
}

if (import.meta.main) {
  await using app = await createMcpApp();
  const srv = await app.listen(3005);
  console.log(`MCP endpoint: ${srv.url}mcp`);
}
