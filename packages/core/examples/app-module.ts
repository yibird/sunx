import { defineModule } from "../index.ts";
import { UserModule } from "./feature.ts";

export const AppModule = defineModule({ name: "AppModule", imports: [UserModule] });
