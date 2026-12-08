import { createApp } from "../index.ts";
import { AppModule } from "./app-module.ts";
import { UserService } from "./feature.ts";

const app = createApp(AppModule);
try {
  await app.init();
  const service = await app.resolve(UserService);
  if (!service.repository) throw new Error("UserRepository was not injected");
} finally {
  await app.close();
}
