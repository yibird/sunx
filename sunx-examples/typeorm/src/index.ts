import { createApp, defineModule, Injectable } from "@sunxjs/core";
import type { Repository } from "typeorm";
import {
  Column,
  Entity,
  InjectRepository,
  PrimaryGeneratedColumn,
  Transactional,
  TypeOrmModule,
} from "@sunxjs/typeorm";

@Entity("demo_notes")
export class Note {
  @PrimaryGeneratedColumn() id!: number;
  @Column("varchar") title!: string;
}

export function createTypeOrmApp() {
  @Injectable()
  class NotesService {
    @InjectRepository(Note)
    readonly notes!: Repository<Note>;

    @Transactional()
    async add(title: string, shouldFail = false): Promise<Note> {
      const saved = await this.notes.save(this.notes.create({ title }));
      if (shouldFail) throw new Error("tx-rollback");
      return saved;
    }

    list() {
      return this.notes.find();
    }
  }

  return {
    NotesService,
    app: createApp(
      defineModule({
        name: "TypeOrmDemo",
        imports: [
          TypeOrmModule.forRoot({
            type: "better-sqlite3",
            database: ":memory:",
            entities: [Note],
            synchronize: true,
          }),
          TypeOrmModule.forFeature([Note]),
        ],
        providers: [NotesService],
      }),
    ),
  };
}

if (import.meta.main) {
  const { app, NotesService } = createTypeOrmApp();
  await app.init();
  const svc = app.get(NotesService);
  await svc.add("First note");
  console.log("Notes:", await svc.list());
  await app.close();
}
