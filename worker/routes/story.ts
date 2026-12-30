import { and, asc, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import type { ChapterStory, StoryChange } from "../../shared/types";
import { storyRows } from "../ai/gather";
import { saveChanges } from "../ai/save-story";
import { storyAt } from "../ai/story";
import { ApiError, type AppContext, type AppEnv, getDb, newId, notFound, readBody } from "../lib";
import { bibleEntries, chapters, volumes } from "../schema";
import { ownChapter } from "./chapters";

const description = z.string().trim().min(1, "请填写内容").max(500, "每条最多 500 字");
const mutation = z.discriminatedUnion("op", [
  z.object({ op: z.literal("edit"), id: z.string(), text: description }),
  z.object({ op: z.literal("remove"), id: z.string() }),
  z.object({ op: z.literal("confirm"), id: z.string(), version: z.number().int().positive() }),
  z.object({ op: z.literal("character"), characterId: z.string(), text: description }),
  z.object({ op: z.literal("plant"), text: description }),
  z.object({ op: z.literal("resolve"), threadId: z.string() }),
]).and(z.object({ baseRevision: z.number().int().nonnegative().optional() }));
const changed = () => new ApiError(409, "story_changed", "这章的故事记录刚刚变过，请核对最新内容后再试");

async function load(c: AppContext, id: string) {
  const db = getDb(c.env);
  const { novelId } = await ownChapter(db, id, c.var.user.id);
  const [ordered, rows, people] = await db.batch([
    db.select({ id: chapters.id, title: chapters.title, version: chapters.version }).from(chapters)
      .innerJoin(volumes, eq(chapters.volumeId, volumes.id))
      .where(eq(chapters.novelId, novelId)).orderBy(asc(volumes.position), asc(chapters.position)),
    storyRows(db, novelId),
    db.select({ id: bibleEntries.id }).from(bibleEntries)
      .where(and(eq(bibleEntries.novelId, novelId), eq(bibleEntries.kind, "character"))),
  ]);
  const index = ordered.findIndex((ch) => ch.id === id);
  if (index < 0) throw notFound("这一章");
  const current = rows.find((r) => r.chapterId === id) ?? { chapterId: id, revision: 0, changes: [] };
  const characters = new Set(people.map((p) => p.id));
  const before = storyAt(ordered.slice(0, index), rows, characters).open;
  return { db, ordered, rows, current, characters, before, version: ordered[index]!.version };
}

export const storyRoutes = new Hono<AppEnv>()
  .get("/chapters/:id/story", async (c) => {
    const { ordered, rows, current, characters, before, version } = await load(c, c.req.param("id"));
    const changes = current.changes.filter((item) => {
      if (item.removed) return false;
      if (item.kind === "character") return characters.has(item.ref);
      if (item.kind === "resolve") return before.some((t) => t.id === item.ref);
      return true;
    });
    const { open, outdated } = storyAt(ordered, rows, characters);
    return c.json({ revision: current.revision, version, changes, before, open, outdated } satisfies ChapterStory);
  })
  .patch("/chapters/:id/story", async (c) => {
    const input = await readBody(c, mutation);
    const { db, current, characters, before, version } = await load(c, c.req.param("id"));
    if (input.baseRevision !== undefined && input.baseRevision !== current.revision) throw changed();
    const changes = [...current.changes];
    if (input.op === "confirm") {
      if (input.version !== version) throw new ApiError(409, "story_changed", "正文已在别处更新，请刷新并核对最新正文后再试");
      const change = changes.find((x) => x.id === input.id && !x.removed && !x.edited);
      if (!change) throw notFound("这条自动记录");
      change.sourceVersion = version;
    } else if (input.op === "edit" || input.op === "remove") {
      const change = changes.find((x) => x.id === input.id && !x.removed);
      if (!change) throw notFound("这条记录");
      if (input.op === "remove") change.removed = true;
      else {
        if (change.kind === "resolve") throw new ApiError(400, "bad_request", "已收的伏笔可以撤销");
        change.text = input.text;
      }
      change.edited = true;
    } else {
      if (input.op === "character" && !characters.has(input.characterId)) throw notFound("这个人物");
      if (input.op === "resolve" && !before.some((t) => t.id === input.threadId)) throw notFound("这条未收的伏笔");
      const ref = input.op === "character" ? input.characterId : input.op === "resolve" ? input.threadId : input.text;
      const existing = changes.find((x) => x.kind === input.op && x.ref === ref);
      const value: StoryChange = {
        id: existing?.id ?? newId(), kind: input.op, ref, text: input.op === "resolve" ? "" : input.text, edited: true, removed: false,
      };
      if (existing) Object.assign(existing, value);
      else changes.push(value);
    }
    if (changes.length > 500) throw new ApiError(400, "too_many", "这一章的故事记录已达上限");
    const sameDraft = input.op === "confirm" ? sql`exists (
      select 1 from ${chapters} where ${chapters.id} = ${current.chapterId} and ${chapters.version} = ${version}
    )` : undefined;
    const result = await saveChanges(db, current, changes, sameDraft);
    if (!result.meta.changes) throw changed();
    return c.body(null, 204);
  });
