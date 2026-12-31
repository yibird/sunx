import { Injectable } from "@sunxjs/core";
import { Controller, Get } from "@sunxjs/http";

@Injectable()
export class GreetingRepo {
  template(): string {
    return "Hello";
  }
}

@Controller("/greet")
@Injectable(GreetingRepo)
export class GreetingController {
  constructor(private readonly repo: GreetingRepo) {}

  @Get("/")
  greet() {
    return { message: `${this.repo.template()}, Sunx!` };
  }
}

if (import.meta.main) {
  console.log("Run `bun test` to exercise @sunxjs/testing harness.");
}
