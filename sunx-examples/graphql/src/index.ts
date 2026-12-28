import { defineModule, Injectable } from "@sunxjs/core";
import {
  Args,
  Field,
  GraphQLModule,
  ID,
  Mutation,
  ObjectType,
  Query,
  Resolver,
} from "@sunxjs/graphql";
import { HttpFactory, HttpModule } from "@sunxjs/http";

@ObjectType()
class Task {
  @Field(() => ID) id!: string;
  @Field(String) title!: string;
  @Field(Boolean) done!: boolean;
}

@Resolver(() => Task)
@Injectable()
export class TaskResolver {
  readonly #tasks: Task[] = [
    Object.assign(new Task(), { id: "1", title: "Evaluate Sunx", done: false }),
  ];

  @Query(() => [Task])
  tasks(): Task[] {
    return this.#tasks;
  }

  @Mutation(() => Task)
  @Args("title", () => String)
  addTask(title: string): Task {
    const task = Object.assign(new Task(), {
      id: String(this.#tasks.length + 1),
      title,
      done: false,
    });
    this.#tasks.push(task);
    return task;
  }
}

export function createGraphQLApp() {
  return HttpFactory.create(
    defineModule({
      name: "GraphQLDemoRoot",
      imports: [
        HttpModule.forRoot({ logRoutes: false, banner: false, session: false }),
        GraphQLModule.forRoot({
          path: "/graphql",
        }),
      ],
      providers: [TaskResolver],
    }),
    { logger: false },
  );
}

if (import.meta.main) {
  await using app = await createGraphQLApp();
  const srv = await app.listen(3002);
  console.log("GraphQL ready at", `${srv.url}graphql`);
}
