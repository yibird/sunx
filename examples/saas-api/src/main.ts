import { HttpFactory } from "@sunxjs/http";
import { createSaasAppModule } from "./app.module.ts";

const port = Number(process.env.PORT ?? 3000);
const app = await HttpFactory.create(createSaasAppModule());
app.enableShutdownHooks();
const server = await app.listen(port);
console.log(`SaaS API ready at ${server.url}`);
