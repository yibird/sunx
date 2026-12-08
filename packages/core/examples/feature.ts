import { defineModule } from "../index.ts";
import { UserRepository } from "./repository.ts";

export class UserService {
  constructor(readonly repository: UserRepository) {}
}

export const UserModule = defineModule({
  name: "UserModule",
  providers: [UserRepository, UserService],
  exports: [UserService],
});
