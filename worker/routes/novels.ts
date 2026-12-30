import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { bookToMarkdown, bookToText } from "../../shared/book";
import { countProse } from "../../shared/prose";
import {
  CONSTRAINT_KEYS, fullSettings, type ChapterMeta, type Novel, type NovelDeletePreview, type NovelDetail, type NovelListItem,
  type Volume, WORDS_MAX, WORDS_MIN,
} from "../../shared/types";
import { ApiError, type AppEnv, type Db, getDb, newId, notFound, readBody } from "../lib";
import { sameChapterSummaries } from "../jobs/summary";
import { chapterBodies, chapters, generationJobs, novels, volumes } from "../schema";
import { materialPatch } from "./materials";
import { jobStub } from "./models";

const Title = z.string().trim().min(1, "标题不能为空").max(100, "标题太长");

const SettingsPatch = z
  .object({
    style: z.string().max(4000),
    styleSample: z.string().max(8000),
    pov: z.enum(["", "first", "third"]),
    taboo: z.string().max(2000),
    defaultWords: z.number().int().min(WORDS_MIN).max(WORDS_MAX),
    outline: z.string().max(30000),
    customRequirements: z.string().max(4000),
    disabledConstraints: z.array(z.enum(CONSTRAINT_KEYS)),
  })
  .partial();

const NovelPatch = z.object({
  title: Title.optional(),
  intro: z.string().max(5000).optional(),
  slug: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9-]{2,59}$/, "链接名用 3 到 60 个小写字母、数字或短横线")
    .optional(),
  settings: SettingsPatch.optional(),
});

const volumeColumns = {
  id: volumes.id, title: volumes.title, position: volumes.position, outline: volumes.outline,
  summary: volumes.summary, summaryEdited: volumes.summaryEdited, summaryAt: volumes.summaryAt,
  orderVersion: volumes.orderVersion,
  summaryOrderChanged: sql<boolean>`${volumes.summary} <> '' and ${volumes.orderVersion} <> ${volumes.summaryOrderVersion}`.mapWith(Boolean),
} satisfies Record<keyof Volume, unknown>;

export const nextOrderVersion = sql`${volumes.orderVersion} + 1`;

/** 作者交来一份摘要时要改的列。内容没变表示作者看过、觉得仍然适用，不算改过 */
export function summaryPatch(next: string | undefined, current: { summary: string; summaryEdited: boolean }) {
  if (next === undefined) return null;
  const empty = !next.trim();
  return { summary: next, summaryEdited: !empty && (current.summaryEdited || next !== current.summary), empty, changed: next !== current.summary };
}

export const chapterMetaColumns = {
  id: chapters.id,
  volumeId: chapters.volumeId,
  title: chapters.title,
  position: chapters.position,
  version: chapters.version,
  wordCount: chapters.wordCount,
  summary: chapters.summary,
  summaryVersion: chapters.summaryVersion,
  summaryEdited: chapters.summaryEdited,
  summaryAt: chapters.summaryAt,
  publishedAt: chapters.publishedAt,
  publishedVersion: chapters.publishedVersion,
  publishedTitle: chapters.publishedTitle,
  updatedAt: chapters.updatedAt,
} satisfies Record<keyof ChapterMeta, unknown>;

/** 所有作者接口都从这里拿作品，顺带保证只能碰自己的 */
export async function ownNovel(db: Db, novelId: string, authorId: string) {
  const row = await db.query.novels.findFirst({ where: and(eq(novels.id, novelId), eq(novels.authorId, authorId)) });
  if (!row) throw notFound("这部作品");
  return row;
}

export async function ownVolume(db: Db, volumeId: string, authorId: string) {
  const [row] = await db
    .select({ volume: volumes })
    .from(volumes)
    .innerJoin(novels, eq(novels.id, volumes.novelId))
    .where(and(eq(volumes.id, volumeId), eq(novels.authorId, authorId)));
  if (!row) throw notFound("这一卷");
  return row.volume;
}

const toNovel = (row: typeof novels.$inferSelect): Novel => ({
  id: row.id,
  title: row.title,
  slug: row.slug,
  intro: row.intro,
  settings: fullSettings(row.settings),
  updatedAt: row.updatedAt,
});

export const newChapterRows = (
  input: { novelId: string; volumeId: string; title: string; position: number; body?: string },
  now = Date.now(),
) => {
  const id = newId();
  const body = input.body ?? "";
  return {
    chapter: {
      id,
      novelId: input.novelId,
      volumeId: input.volumeId,
      title: input.title,
      position: input.position,
      wordCount: countProse(body),
      createdAt: now,
      updatedAt: now,
    } satisfies typeof chapters.$inferInsert,
    body: { chapterId: id, draft: body } satisfies typeof chapterBodies.$inferInsert,
  };
};

export const novelRoutes = new Hono<AppEnv>()
  .get("/novels", async (c) => {
    const db = getDb(c.env);
    const rows = await db
      .select({
        id: novels.id,
        title: novels.title,
        slug: novels.slug,
        intro: novels.intro,
        updatedAt: novels.updatedAt,
        blockedAt: novels.blockedAt,
        chapterCount: sql<number>`count(${chapters.id})`,
        publishedCount: sql<number>`count(${chapters.publishedAt})`,
        wordCount: sql<number>`coalesce(sum(${chapters.wordCount}), 0)`,
      })
      .from(novels)
      .leftJoin(chapters, eq(chapters.novelId, novels.id))
      .where(eq(novels.authorId, c.var.user.id))
      .groupBy(novels.id)
      .orderBy(desc(novels.updatedAt));
    return c.json(rows satisfies NovelListItem[]);
  })
  .post("/novels", async (c) => {
    const { title, empty } = await readBody(c, z.object({ title: Title, empty: z.boolean().optional() }));
    const db = getDb(c.env);
    const now = Date.now();
    const novel = { id: newId(), authorId: c.var.user.id, title, slug: newId(10), createdAt: now, updatedAt: now };
    // 导入时卷和章随后就来，不用先建空的
    if (empty) {
      await db.insert(novels).values(novel);
      return c.json({ id: novel.id }, 201);
    }
    const volume = { id: newId(), novelId: novel.id, title: "第一卷", position: 0 };
    const first = newChapterRows({ novelId: novel.id, volumeId: volume.id, title: "第一章", position: 0 }, now);
    await db.batch([
      db.insert(novels).values(novel),
      db.insert(volumes).values(volume),
      db.insert(chapters).values(first.chapter),
      db.insert(chapterBodies).values(first.body),
    ]);
    return c.json({ id: novel.id, chapterId: first.chapter.id }, 201);
  })
  .get("/novels/:id", async (c) => {
    const db = getDb(c.env);
    const novel = await ownNovel(db, c.req.param("id"), c.var.user.id);
    // 删除前只核对目录和发布状态，不需要下载全书的摘要、大纲和生成单。
    if (c.req.query("view") === "delete") {
      const rows = await db.select({ id: chapters.id, publishedAt: chapters.publishedAt })
        .from(chapters).where(eq(chapters.novelId, novel.id));
      return c.json({
        title: novel.title, slug: novel.slug, chapterIds: rows.map((row) => row.id),
        publishedCount: rows.filter((row) => row.publishedAt !== null).length,
      } satisfies NovelDeletePreview);
    }
    const [vols, chaps] = await db.batch([
      db
        .select(volumeColumns)
        .from(volumes)
        .where(eq(volumes.novelId, novel.id))
        .orderBy(asc(volumes.position)),
      db.select(chapterMetaColumns).from(chapters).where(eq(chapters.novelId, novel.id)).orderBy(asc(chapters.position)),
    ]);
    return c.json({ novel: toNovel(novel), volumes: vols, chapters: chaps } satisfies NovelDetail);
  })
  .patch("/novels/:id", async (c) => {
    const patch = await readBody(c, NovelPatch);
    const db = getDb(c.env);
    const novel = await ownNovel(db, c.req.param("id"), c.var.user.id);
    if (patch.slug && patch.slug !== novel.slug) {
      const taken = await db.query.novels.findFirst({ where: eq(novels.slug, patch.slug), columns: { id: true } });
      if (taken) throw new ApiError(409, "slug_taken", "这个链接名已经被用了");
    }
    const { settings, ...rest } = patch;
    const [updated] = await db
      .update(novels)
      .set({ ...rest, ...(settings ? { settings: { ...novel.settings, ...settings } } : {}), updatedAt: Date.now() })
      .where(eq(novels.id, novel.id))
      .returning();
    return c.json(toNovel(updated!));
  })
  .delete("/novels/:id", async (c) => {
    const db = getDb(c.env);
    const novel = await ownNovel(db, c.req.param("id"), c.var.user.id);
    const { title, chapterCount, publishedCount } = await readBody(c, z.object({
      title: Title, chapterCount: z.number().int().nonnegative(), publishedCount: z.number().int().nonnegative(),
    }));
    // 把弹窗里核对过的内容放进删除条件，避免别处刚改名、加章或发布时误删。
    const [running, deleted] = await db.batch([
      db.select({ id: generationJobs.id, model: generationJobs.model }).from(generationJobs)
        .where(and(eq(generationJobs.novelId, novel.id), eq(generationJobs.status, "running"))),
      db.delete(novels).where(and(
        eq(novels.id, novel.id), eq(novels.authorId, c.var.user.id), eq(novels.title, title),
        sql`(select count(*) from ${chapters} where ${chapters.novelId} = ${novel.id}) = ${chapterCount}`,
        sql`(select count(${chapters.publishedAt}) from ${chapters} where ${chapters.novelId} = ${novel.id}) = ${publishedCount}`,
      )),
    ]);
    if (!deleted.meta.changes) throw new ApiError(409, "novel_changed", "作品名、章节数或发布状态有变化，请重新核对后再删除");
    await Promise.allSettled(running.map((job) => jobStub(c.env, job.model.region, job.id).cancel()));
    return c.body(null, 204);
  })
  .put("/novels/:id/order", async (c) => {
    const { volumes: order } = await readBody(
      c,
      z.object({ volumes: z.array(z.object({ id: z.string(), chapters: z.array(z.string()) })).min(1) }),
    );
    const db = getDb(c.env);
    const novel = await ownNovel(db, c.req.param("id"), c.var.user.id);
    const [vols, chaps] = await db.batch([
      db.select({ id: volumes.id }).from(volumes).where(eq(volumes.novelId, novel.id)),
      db.select({ id: chapters.id, volumeId: chapters.volumeId }).from(chapters)
        .where(eq(chapters.novelId, novel.id)).orderBy(asc(chapters.position)),
    ]);
    // 必须恰好覆盖现有的卷和章，否则说明页面上的目录已经过时
    const same = (sent: string[], have: { id: string }[]) => {
      const ids = new Set(sent);
      return sent.length === have.length && ids.size === sent.length && have.every((x) => ids.has(x.id));
    };
    if (!same(order.map((v) => v.id), vols) || !same(order.flatMap((v) => v.chapters), chaps)) {
      throw new ApiError(409, "stale_order", "目录已经在别处改动，请刷新后再排序");
    }
    // 只比较卷内的先后。整卷移动或补齐删除留下的序号空缺，都不影响卷摘要。
    const before = new Map(vols.map((v) => [v.id, [] as string[]]));
    for (const ch of chaps) before.get(ch.volumeId)!.push(ch.id);
    const updates = order.flatMap((volume, vi) => {
      const ids = before.get(volume.id)!;
      const changed = ids.length !== volume.chapters.length || ids.some((id, i) => id !== volume.chapters[i]);
      return [
        db.update(volumes).set({ position: vi, orderVersion: changed ? nextOrderVersion : undefined }).where(eq(volumes.id, volume.id)),
        ...volume.chapters.map((id, ci) =>
          db.update(chapters).set({ volumeId: volume.id, position: ci }).where(eq(chapters.id, id)),
        ),
      ];
    });
    await db.batch(updates as [(typeof updates)[number], ...typeof updates]);
    return c.body(null, 204);
  })
  .get("/novels/:id/export", async (c) => {
    const markdown = c.req.query("format") === "md";
    const db = getDb(c.env);
    const novel = await ownNovel(db, c.req.param("id"), c.var.user.id);
    const [vols, chaps] = await db.batch([
      db.select({ id: volumes.id, title: volumes.title }).from(volumes).where(eq(volumes.novelId, novel.id)).orderBy(asc(volumes.position)),
      db.select({ id: chapters.id, title: chapters.title, volumeId: chapters.volumeId }).from(chapters).where(eq(chapters.novelId, novel.id)).orderBy(asc(chapters.position)),
    ]);
    // 正文分批读，一次读太多会超过单次查询的限制
    const bodies = new Map<string, string>();
    for (let i = 0; i < chaps.length; i += 40) {
      const rows = await db
        .select({ id: chapterBodies.chapterId, draft: chapterBodies.draft })
        .from(chapterBodies)
        .where(inArray(chapterBodies.chapterId, chaps.slice(i, i + 40).map((x) => x.id)));
      for (const r of rows) bodies.set(r.id, r.draft);
    }
    const book = {
      title: novel.title,
      intro: novel.intro,
      volumes: vols.map((v) => ({ title: v.title, chapters: chaps.filter((x) => x.volumeId === v.id).map((x) => ({ title: x.title, body: bodies.get(x.id) ?? "" })) })),
    };
    const name = encodeURIComponent(`${novel.title.replace(/[\\/:*?"<>|]/g, " ").trim() || "novel"}.${markdown ? "md" : "txt"}`);
    return c.body(markdown ? bookToMarkdown(book) : bookToText(book), 200, {
      "content-type": markdown ? "text/markdown; charset=utf-8" : "text/plain; charset=utf-8",
      "content-disposition": `attachment; filename*=UTF-8''${name}`,
    });
  })
  .post("/novels/:id/volumes", async (c) => {
    const { title } = await readBody(c, z.object({ title: Title }));
    const db = getDb(c.env);
    const novel = await ownNovel(db, c.req.param("id"), c.var.user.id);
    const [last] = await db
      .select({ max: sql<number>`coalesce(max(${volumes.position}), -1)` })
      .from(volumes)
      .where(eq(volumes.novelId, novel.id));
    const volume = { id: newId(), novelId: novel.id, title, position: last!.max + 1 };
    await db.insert(volumes).values(volume);
    return c.json({ id: volume.id }, 201);
  })
  .patch("/volumes/:id", async (c) => {
    const { base, ...input } = await readBody(
      c,
      z.object({
        title: Title.optional(), outline: z.string().max(20000).optional(), summary: z.string().max(10000).optional(),
        base: z.object({ outline: z.string().max(20000).optional(), summary: z.string().max(10000).optional() }).optional(),
      }),
    );
    const db = getDb(c.env);
    const load = () => ownVolume(db, c.req.param("id"), c.var.user.id);
    const volume = await load();
    const patch = materialPatch(input, base, volume);
    if (!Object.keys(patch).length) return c.body(null, 204);
    const summary = summaryPatch(patch.summary, volume);
    const values = { ...patch, ...(summary && {
      summaryEdited: summary.summaryEdited, summaryAt: summary.empty ? null : Date.now(), summaryOrderVersion: volume.orderVersion,
    }) };
    const saved = await db.update(volumes).set(values).where(and(
      eq(volumes.id, volume.id),
      base?.summary !== undefined && patch.summary !== undefined ? eq(volumes.summary, volume.summary) : undefined,
      base?.outline !== undefined && patch.outline !== undefined ? eq(volumes.outline, volume.outline) : undefined,
    ));
    if (!saved.meta.changes && Object.keys(materialPatch(input, base, await load())).length) {
      throw new ApiError(409, "material_retry", "本卷刚有更新，请重试保存");
    }
    return c.body(null, 204);
  })
  .post("/volumes/:id/confirm-summary", async (c) => {
    const input = await readBody(c, z.object({
      summary: z.string().min(1).max(10000), orderVersion: z.number().int().nonnegative(), lastSummaryAt: z.number().int().nullable(),
    }));
    const db = getDb(c.env);
    const volume = await ownVolume(db, c.req.param("id"), c.var.user.id);
    // 只确认作者刚核对过的版本，不能把其他窗口的重排或新摘要一起标为已读。
    const saved = await db.update(volumes).set({ summaryOrderVersion: input.orderVersion, summaryAt: Date.now() })
      .where(and(eq(volumes.id, volume.id), eq(volumes.summary, input.summary), eq(volumes.orderVersion, input.orderVersion),
        sameChapterSummaries(volume.id, input.lastSummaryAt)));
    if (!saved.meta.changes) throw new ApiError(409, "summary_changed", "目录或摘要在别处改过了，请核对后再确认");
    return c.body(null, 204);
  })
  .delete("/volumes/:id", async (c) => {
    const db = getDb(c.env);
    const volume = await ownVolume(db, c.req.param("id"), c.var.user.id);
    const inside = await db.query.chapters.findFirst({ where: eq(chapters.volumeId, volume.id), columns: { id: true } });
    if (inside) throw new ApiError(409, "volume_not_empty", "卷里还有章节，先移走或删除它们");
    const count = await db.$count(volumes, eq(volumes.novelId, volume.novelId));
    if (count <= 1) throw new ApiError(409, "last_volume", "至少要保留一卷");
    await db.delete(volumes).where(eq(volumes.id, volume.id));
    return c.body(null, 204);
  })
  .post("/volumes/:id/chapters", async (c) => {
    const { title } = await readBody(c, z.object({ title: Title }));
    const db = getDb(c.env);
    const volume = await ownVolume(db, c.req.param("id"), c.var.user.id);
    const [last] = await db
      .select({ max: sql<number>`coalesce(max(${chapters.position}), -1)` })
      .from(chapters)
      .where(eq(chapters.volumeId, volume.id));
    const rows = newChapterRows({ novelId: volume.novelId, volumeId: volume.id, title, position: last!.max + 1 });
    await db.batch([
      db.insert(chapters).values(rows.chapter), db.insert(chapterBodies).values(rows.body),
      db.update(volumes).set({ orderVersion: nextOrderVersion }).where(eq(volumes.id, volume.id)),
    ]);
    return c.json({ id: rows.chapter.id }, 201);
  })
  .post("/volumes/:id/chapters/batch", async (c) => {
    const input = await readBody(c, z.object({ chapters: z.array(z.object({ title: Title, body: z.string().max(300_000, "有一章太长了，请拆成几章") })).min(1).max(20) }));
    const db = getDb(c.env);
    const volume = await ownVolume(db, c.req.param("id"), c.var.user.id);
    const [last] = await db
      .select({ max: sql<number>`coalesce(max(${chapters.position}), -1)` })
      .from(chapters)
      .where(eq(chapters.volumeId, volume.id));
    const rows = input.chapters.map((x, i) => newChapterRows({ novelId: volume.novelId, volumeId: volume.id, ...x, position: last!.max + 1 + i }));
    const statements = rows.flatMap((r) => [db.insert(chapters).values(r.chapter), db.insert(chapterBodies).values(r.body)]);
    await db.batch([db.update(volumes).set({ orderVersion: nextOrderVersion }).where(eq(volumes.id, volume.id)), ...statements]);
    return c.json({ count: rows.length }, 201);
  });

