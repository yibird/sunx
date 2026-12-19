import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DataSource, EntitySchema, type TreeRepository } from "typeorm";
import {
  AfterInsert,
  AfterLoad,
  BeforeInsert,
  BeforeUpdate,
  BunSqliteDriver,
  Check,
  ChildEntity,
  Column,
  CreateDateColumn,
  DeleteDateColumn,
  Entity,
  Index,
  JoinColumn,
  JoinTable,
  ManyToMany,
  ManyToOne,
  OneToMany,
  OneToOne,
  PrimaryGeneratedColumn,
  RelationId,
  TableInheritance,
  Tree,
  TreeChildren,
  TreeParent,
  TypeOrmConfigurationError,
  Unique,
  UpdateDateColumn,
  VersionColumn,
  legacy,
} from "../index.ts";

describe("TC39 Stage 3 TypeORM decorators", () => {
  test("entities, relations, indices, checks, uniques, dates, version, and soft-delete work on bun:sqlite", async () => {
    @Entity("dec_tags")
    class Tag {
      @PrimaryGeneratedColumn() id!: number;
      @Column("varchar", { unique: true }) label!: string;
    }

    @Entity("dec_profiles")
    class Profile {
      @PrimaryGeneratedColumn() id!: number;
      @Column("varchar") bio!: string;
    }

    @Entity("dec_owners")
    @Unique(["email"])
    @Check("rating >= 0")
    class Owner {
      @PrimaryGeneratedColumn() id!: number;
      @Column("varchar") name!: string;
      @Column("varchar") email!: string;
      @Column("int", { default: 0 }) rating!: number;
      @OneToOne(() => Profile, { cascade: ["insert", "update"], nullable: true })
      @JoinColumn()
      profile!: Profile | null;
      @OneToMany(() => Cat, (cat) => cat.owner)
      cats!: Cat[];
      @CreateDateColumn() createdAt!: Date;
      @UpdateDateColumn() updatedAt!: Date;
      @DeleteDateColumn() deletedAt!: Date | null;
      @VersionColumn() version!: number;
    }

    @Entity("dec_cats")
    @Index(["name", "age"])
    class Cat {
      @PrimaryGeneratedColumn() id!: number;
      @Column("varchar") name!: string;
      @Column("int") age!: number;
      @ManyToOne(() => Owner, (owner) => owner.cats, { nullable: true })
      owner!: Owner | null;
      @RelationId((cat: Cat) => cat.owner)
      ownerId!: number | null;
      @ManyToMany(() => Tag, { cascade: true })
      @JoinTable({ name: "dec_cat_tags" })
      tags!: Tag[];
    }

    const ds = new DataSource({
      type: "better-sqlite3",
      database: ":memory:",
      driver: BunSqliteDriver,
      entities: [Tag, Profile, Owner, Cat],
      synchronize: true,
    });
    await ds.initialize();
    try {
      const owners = ds.getRepository(Owner);
      const cats = ds.getRepository(Cat);
      const tags = ds.getRepository(Tag);

      const owner = await owners.save(
        owners.create({
          name: "Alice",
          email: "alice@example.com",
          rating: 5,
          profile: { bio: "Loves cats" },
        }),
      );
      expect(owner.id).toBeGreaterThan(0);
      expect(owner.version).toBe(1);
      expect(owner.createdAt).toBeInstanceOf(Date);

      const tag = await tags.save(tags.create({ label: "fluffy" }));
      const cat = await cats.save(cats.create({ name: "Milo", age: 3, owner, tags: [tag] }));

      const loaded = await cats.findOneOrFail({
        where: { id: cat.id },
        relations: { owner: { profile: true }, tags: true },
      });
      expect(loaded.owner?.name).toBe("Alice");
      expect(loaded.owner?.profile?.bio).toBe("Loves cats");
      expect(loaded.ownerId).toBe(owner.id);
      expect(loaded.tags.map((t) => t.label)).toEqual(["fluffy"]);

      // Soft delete & recover
      await owners.softRemove(owner);
      expect(await owners.findOneBy({ id: owner.id })).toBeNull();
      const deleted = await owners.findOne({ where: { id: owner.id }, withDeleted: true });
      expect(deleted?.deletedAt).toBeInstanceOf(Date);

      // Unique & check constraints enforced
      await expect(
        owners.save(owners.create({ name: "Dup", email: "alice@example.com", rating: 1 })),
      ).rejects.toThrow();
      await expect(
        owners.save(owners.create({ name: "Neg", email: "neg@example.com", rating: -1 })),
      ).rejects.toThrow();
    } finally {
      await ds.destroy();
    }
  });

  test("undecorated base class columns reach multiple child entities without leaking", async () => {
    abstract class TimestampedBase {
      @PrimaryGeneratedColumn() id!: number;
      @Column("varchar") tenant!: string;
    }

    @Entity("inh_alpha")
    class Alpha extends TimestampedBase {
      @Column("varchar") a!: string;
    }

    @Entity("inh_beta")
    class Beta extends TimestampedBase {
      @Column("int") b!: number;
    }

    const ds = new DataSource({
      type: "better-sqlite3",
      database: ":memory:",
      driver: BunSqliteDriver,
      entities: [Alpha, Beta],
      synchronize: true,
    });
    await ds.initialize();
    try {
      const aCols = ds.getMetadata(Alpha).columns.map((c) => c.propertyName);
      const bCols = ds.getMetadata(Beta).columns.map((c) => c.propertyName);
      expect(aCols).toEqual(["id", "tenant", "a"]);
      expect(bCols).toEqual(["id", "tenant", "b"]);
    } finally {
      await ds.destroy();
    }
  });

  test("single-table inheritance (@TableInheritance + @ChildEntity) works without duplicate columns", async () => {
    @Entity("sti_content")
    @TableInheritance({ column: { type: "varchar", name: "kind" } })
    class Content {
      @PrimaryGeneratedColumn() id!: number;
      @Column("varchar") title!: string;
    }

    @ChildEntity("photo")
    class Photo extends Content {
      @Column("varchar") size!: string;
    }

    const ds = new DataSource({
      type: "better-sqlite3",
      database: ":memory:",
      driver: BunSqliteDriver,
      entities: [Content, Photo],
      synchronize: true,
    });
    await ds.initialize();
    try {
      const photos = ds.getRepository(Photo);
      const saved = await photos.save(photos.create({ title: "Sunset", size: "4K" }));
      const found = await photos.findOneByOrFail({ id: saved.id });
      expect(found.title).toBe("Sunset");
      expect(found.size).toBe("4K");
      expect(await ds.getRepository(Content).count()).toBe(1);
    } finally {
      await ds.destroy();
    }
  });

  test("embedded classes without class decorators flush automatically (including nested)", async () => {
    class Geo {
      @Column("double") lat!: number;
      @Column("double") lng!: number;
    }

    class Address {
      @Column("varchar") city!: string;
      @Column(() => Geo) geo!: Geo;
    }

    @Entity("emb_users")
    class User {
      @PrimaryGeneratedColumn() id!: number;
      @Column("varchar") name!: string;
      @Column(() => Address) address!: Address;
    }

    const ds = new DataSource({
      type: "better-sqlite3",
      database: ":memory:",
      driver: BunSqliteDriver,
      entities: [User],
      synchronize: true,
    });
    await ds.initialize();
    try {
      const repo = ds.getRepository(User);
      const saved = await repo.save(
        repo.create({
          name: "Bob",
          address: { city: "Shanghai", geo: { lat: 31.23, lng: 121.47 } },
        }),
      );
      const found = await repo.findOneByOrFail({ id: saved.id });
      expect(found.address.city).toBe("Shanghai");
      expect(found.address.geo.lat).toBeCloseTo(31.23);
    } finally {
      await ds.destroy();
    }
  });

  test("accessors precede plain-field columns and lifecycle listeners fire on entity instances", async () => {
    const events: string[] = [];

    @Entity("acc_items")
    class Item {
      @PrimaryGeneratedColumn() id!: number;
      @Column("varchar") accessor code!: string;
      @Column("varchar") label!: string;

      @BeforeInsert()
      onBeforeInsert() {
        events.push(`beforeInsert:${this.code}`);
        this.label = this.label.trim();
      }

      @AfterInsert()
      onAfterInsert() {
        events.push(`afterInsert:${this.id}`);
      }

      @BeforeUpdate()
      onBeforeUpdate() {
        events.push(`beforeUpdate:${this.id}`);
      }

      @AfterLoad()
      onAfterLoad() {
        events.push(`afterLoad:${this.id}`);
      }
    }

    const ds = new DataSource({
      type: "better-sqlite3",
      database: ":memory:",
      driver: BunSqliteDriver,
      entities: [Item],
      synchronize: true,
    });
    await ds.initialize();
    try {
      const colNames = ds.getMetadata(Item).columns.map((c) => c.propertyName);
      expect(colNames.indexOf("code")).toBeLessThan(colNames.indexOf("label"));

      const repo = ds.getRepository(Item);
      const item = await repo.save(repo.create({ code: "A1", label: "  padded  " }));
      expect(item.label).toBe("padded");
      expect(events).toContain("beforeInsert:A1");
      expect(events).toContain(`afterInsert:${item.id}`);

      item.label = "updated";
      await repo.save(item);
      expect(events).toContain(`beforeUpdate:${item.id}`);

      await repo.findOneByOrFail({ id: item.id });
      expect(events).toContain(`afterLoad:${item.id}`);
    } finally {
      await ds.destroy();
    }
  });

  test("closure-table @Tree entity works with TreeRepository", async () => {
    @Entity("tree_categories")
    @Tree("closure-table")
    class Category {
      @PrimaryGeneratedColumn() id!: number;
      @Column("varchar") name!: string;
      @TreeChildren() children!: Category[];
      @TreeParent() parent!: Category | null;
    }

    const ds = new DataSource({
      type: "better-sqlite3",
      database: ":memory:",
      driver: BunSqliteDriver,
      entities: [Category],
      synchronize: true,
    });
    await ds.initialize();
    try {
      const treeRepo: TreeRepository<Category> = ds.getTreeRepository(Category);
      const root = await treeRepo.save(treeRepo.create({ name: "Root" }));
      await treeRepo.save(treeRepo.create({ name: "Child", parent: root }));

      const trees = await treeRepo.findTrees();
      expect(trees).toHaveLength(1);
      expect(trees[0]!.name).toBe("Root");
      expect(trees[0]!.children.map((c) => c.name)).toEqual(["Child"]);
    } finally {
      await ds.destroy();
    }
  });

  test("EntitySchema works alongside decorator-free models and legacy() adapts custom decorators", async () => {
    interface Note {
      id: number;
      body: string;
    }
    const NoteSchema = new EntitySchema<Note>({
      name: "Note",
      tableName: "schema_notes",
      columns: {
        id: { type: "integer", primary: true, generated: true },
        body: { type: "varchar" },
      },
    });

    const seen: string[] = [];
    const customLegacyClass = (target: Function) => {
      seen.push(`class:${target.name}`);
    };
    const customLegacyField = (_proto: object, key: string | symbol) => {
      seen.push(`field:${String(key)}`);
    };

    @legacy(customLegacyClass)
    class Decorated {
      @legacy(customLegacyField) foo!: string;
    }
    expect(Decorated.name).toBe("Decorated");
    expect(seen).toEqual(["field:foo", "class:Decorated"]);

    expect(() => legacy(null as never)).toThrow(TypeOrmConfigurationError);

    const ds = new DataSource({
      type: "better-sqlite3",
      database: ":memory:",
      driver: BunSqliteDriver,
      entities: [NoteSchema],
      synchronize: true,
    });
    await ds.initialize();
    try {
      const repo = ds.getRepository(NoteSchema);
      await repo.save({ body: "hello schema" });
      expect((await repo.find()).map((n) => n.body)).toEqual(["hello schema"]);
    } finally {
      await ds.destroy();
    }
  });

  test("lazy relation created via repo.create() works on file-backed SQLite", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sunx-typeorm-lazy-"));
    const dbPath = join(dir, "lazy.db");

    @Entity("lazy_authors")
    class Author {
      @PrimaryGeneratedColumn() id!: number;
      @Column("varchar") name!: string;
    }

    @Entity("lazy_posts")
    class Post {
      @PrimaryGeneratedColumn() id!: number;
      @Column("varchar") title!: string;
      @ManyToOne(() => Author, { lazy: true, nullable: true })
      author!: Promise<Author | null>;
    }

    const ds = new DataSource({
      type: "better-sqlite3",
      database: dbPath,
      driver: BunSqliteDriver,
      entities: [Author, Post],
      synchronize: true,
    });
    await ds.initialize();
    try {
      const authors = ds.getRepository(Author);
      const posts = ds.getRepository(Post);
      const author = await authors.save(authors.create({ name: "Ada" }));
      const post = posts.create({ title: "Engines" });
      post.author = Promise.resolve(author);
      const saved = await posts.save(post);
      const loaded = await posts.findOneByOrFail({ id: saved.id });
      expect((await loaded.author)?.name).toBe("Ada");
    } finally {
      await ds.destroy();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
