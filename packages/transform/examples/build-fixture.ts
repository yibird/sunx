import { UserRepository } from "../../core/examples/repository.ts";
export { UserRepository };

export class BuildFixture {
  constructor(readonly repository: UserRepository) {}
}
