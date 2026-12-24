import { test } from "bun:test";
import { z } from "zod";
import { type } from "arktype";
import * as v from "valibot";
import { extractJsonSchema } from "../src/validation/schema.ts";

test("probe", () => {
  const Node = z.object({
    id: z.string(),
    get children() {
      return z.array(Node);
    },
  });
  console.log("zod rec", JSON.stringify(extractJsonSchema(Node, "output")));
  console.log("zod obj", JSON.stringify(extractJsonSchema(z.object({ a: z.string() }), "output")));
  console.log(
    "zod tuple",
    JSON.stringify(extractJsonSchema(z.tuple([z.object({ a: z.string() })]), "output")),
  );
  console.log("zod date", JSON.stringify(extractJsonSchema(z.object({ d: z.date() }), "output")));
  const A = type({ a: "string" });
  console.log(
    "ark std keys",
    Object.keys(A["~standard"]),
    JSON.stringify(extractJsonSchema(A, "output")),
  );
  console.log("ark validate", JSON.stringify(A["~standard"].validate({ a: "x", secret: 1 })));
  const V = v.object({ a: v.string() });
  console.log(
    "valibot std keys",
    Object.keys(V["~standard"]),
    JSON.stringify(extractJsonSchema(V, "output")),
  );
  console.log(
    "valibot msg",
    JSON.stringify(
      v.safeParse(v.pipe(v.string(), v.email()), "sk_live_SECRET").issues?.[0]?.message,
    ),
  );
  console.log(
    "valibot msg2",
    JSON.stringify(v.safeParse(v.picklist(["a"]), "sk_live_SECRET").issues?.[0]?.message),
  );
  console.log(
    "ark msg",
    JSON.stringify(type("string.email")["~standard"].validate("sk_live_SECRET")),
  );
  console.log("zod msg", JSON.stringify(z.literal("a")["~standard"].validate("sk_live_SECRET")));
  console.log("zod email", JSON.stringify(z.email()["~standard"].validate("sk_live_SECRET")));
});
