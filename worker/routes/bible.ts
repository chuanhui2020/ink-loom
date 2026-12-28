import { and, asc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import type { BibleEntry } from "../../shared/types";
import { ApiError, type AppEnv, type Db, getDb, newId, notFound, readBody } from "../lib";
import { bibleEntries, novels } from "../schema";
import { ownNovel } from "./novels";

const Entry = z.object({
  kind: z.enum(["character", "place", "world"]),
  name: z.string().trim().min(1, "请填写名称").max(60, "名称太长"),
  aliases: z.array(z.string().trim().min(1).max(60)).max(20, "别名最多 20 个"),
  content: z.string().max(8000, "设定内容最多 8000 字"),
  pinned: z.boolean(),
});

const columns = {
  id: bibleEntries.id, kind: bibleEntries.kind, name: bibleEntries.name, aliases: bibleEntries.aliases,
  content: bibleEntries.content, pinned: bibleEntries.pinned, updatedAt: bibleEntries.updatedAt,
} satisfies Record<keyof BibleEntry, unknown>;

async function ownEntry(db: Db, id: string, authorId: string) {
  const [row] = await db
    .select({ id: bibleEntries.id })
    .from(bibleEntries)
    .innerJoin(novels, eq(novels.id, bibleEntries.novelId))
    .where(and(eq(bibleEntries.id, id), eq(novels.authorId, authorId)));
  if (!row) throw notFound("这条设定");
  return row;
}

export const bibleRoutes = new Hono<AppEnv>()
  .get("/novels/:id/bible", async (c) => {
    const db = getDb(c.env);
    const novel = await ownNovel(db, c.req.param("id"), c.var.user.id);
    return c.json((await db.select(columns).from(bibleEntries).where(eq(bibleEntries.novelId, novel.id)).orderBy(asc(bibleEntries.createdAt))) satisfies BibleEntry[]);
  })
  .post("/novels/:id/bible", async (c) => {
    const input = await readBody(c, Entry);
    const db = getDb(c.env);
    const novel = await ownNovel(db, c.req.param("id"), c.var.user.id);
    if ((await db.$count(bibleEntries, eq(bibleEntries.novelId, novel.id))) >= 1000) throw new ApiError(409, "too_many", "一部作品最多 1000 条设定");
    const now = Date.now();
    const [row] = await db.insert(bibleEntries).values({ id: newId(), novelId: novel.id, ...input, createdAt: now, updatedAt: now }).returning(columns);
    return c.json(row satisfies BibleEntry | undefined, 201);
  })
  .patch("/bible/:id", async (c) => {
    const patch = await readBody(c, Entry.partial());
    const db = getDb(c.env);
    const entry = await ownEntry(db, c.req.param("id"), c.var.user.id);
    const [row] = await db.update(bibleEntries).set({ ...patch, updatedAt: Date.now() }).where(eq(bibleEntries.id, entry.id)).returning(columns);
    return c.json(row satisfies BibleEntry | undefined);
  })
  .delete("/bible/:id", async (c) => {
    const db = getDb(c.env);
    const entry = await ownEntry(db, c.req.param("id"), c.var.user.id);
    await db.delete(bibleEntries).where(eq(bibleEntries.id, entry.id));
    return c.body(null, 204);
  });
