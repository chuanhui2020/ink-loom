import { and, desc, eq, exists, ne, notInArray, sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { countProse } from "../../shared/prose";
import {
  EMPTY_BRIEF, EXTRA_MAX, WORDS_MAX, WORDS_MIN, type ChapterDetail, type SnapshotMeta, type SnapshotReason,
} from "../../shared/types";
import { ApiError, type AppEnv, type Db, getDb, newId, notFound, readBody } from "../lib";
import { chapterBodies, chapters, chapterSnapshots, novels } from "../schema";
import { chapterMetaColumns, summaryPatch } from "./novels";

/** 约 20 万字。D1 单行上限 2 MB，草稿和发布版在同一行 */
const BODY_MAX = 300_000;
const AUTO_SNAPSHOT_INTERVAL = 10 * 60 * 1000;
/** 发布快照之外，每章保留的份数 */
const SNAPSHOT_KEEP = 50;

const Body = z.string().max(BODY_MAX, "这一章太长了，请拆成几章");

export const BriefSchema = z.object({
  points: z.array(z.string().max(500, "单条要点最多 500 字")).max(30, "要点最多 30 条"),
  characters: z.array(z.string()).max(50),
  ending: z.string().max(500),
  targetWords: z.number().int().min(WORDS_MIN).max(WORDS_MAX).nullable(),
  extra: z.string().max(EXTRA_MAX, `补充要求最多 ${EXTRA_MAX} 字`),
});

export async function ownChapter(db: Db, chapterId: string, authorId: string) {
  const [row] = await db
    .select({ chapter: chapters })
    .from(chapters)
    .innerJoin(novels, eq(novels.id, chapters.novelId))
    .where(and(eq(chapters.id, chapterId), eq(novels.authorId, authorId)));
  if (!row) throw notFound("这一章");
  return row.chapter;
}

const snapshotRow = (chapterId: string, reason: SnapshotReason, body: string) => ({
  id: newId(),
  chapterId,
  reason,
  body,
  wordCount: countProse(body),
  createdAt: Date.now(),
});

/** 只清理非发布的快照，发布时的全部保留 */
const trimSnapshots = (db: Db, chapterId: string) =>
  db.delete(chapterSnapshots).where(
    and(
      eq(chapterSnapshots.chapterId, chapterId),
      ne(chapterSnapshots.reason, "publish"),
      notInArray(
        chapterSnapshots.id,
        db
          .select({ id: chapterSnapshots.id })
          .from(chapterSnapshots)
          .where(and(eq(chapterSnapshots.chapterId, chapterId), ne(chapterSnapshots.reason, "publish")))
          .orderBy(desc(chapterSnapshots.createdAt))
          .limit(SNAPSHOT_KEEP),
      ),
    ),
  );

export const chapterRoutes = new Hono<AppEnv>()
  .get("/chapters/:id", async (c) => {
    const db = getDb(c.env);
    const [row] = await db
      .select({ chapter: chapterMetaColumns, brief: chapters.brief, draft: chapterBodies.draft })
      .from(chapters)
      .innerJoin(novels, eq(novels.id, chapters.novelId))
      .innerJoin(chapterBodies, eq(chapterBodies.chapterId, chapters.id))
      .where(and(eq(chapters.id, c.req.param("id")), eq(novels.authorId, c.var.user.id)));
    if (!row) throw notFound("这一章");
    return c.json({ ...row, brief: { ...EMPTY_BRIEF, ...row.brief } } satisfies ChapterDetail);
  })
  .patch("/chapters/:id", async (c) => {
    const patch = await readBody(
      c,
      z.object({
        title: z.string().trim().min(1, "标题不能为空").max(100, "标题太长").optional(),
        summary: z.string().max(4000, "摘要最多 4000 字").optional(),
        brief: BriefSchema.optional(),
      }),
    );
    const db = getDb(c.env);
    const chapter = await ownChapter(db, c.req.param("id"), c.var.user.id);
    const summary = summaryPatch(patch.summary, chapter);
    await db
      .update(chapters)
      .set({
        ...patch,
        // 作者交来的摘要视为对当前版本有效
        ...(summary && {
          summaryEdited: summary.summaryEdited,
          summaryVersion: summary.empty ? null : chapter.version,
          ...(summary.changed ? { summaryAt: summary.empty ? null : Date.now() } : {}),
        }),
      })
      .where(eq(chapters.id, chapter.id));
    return c.body(null, 204);
  })
  .delete("/chapters/:id", async (c) => {
    const db = getDb(c.env);
    const chapter = await ownChapter(db, c.req.param("id"), c.var.user.id);
    await db.delete(chapters).where(eq(chapters.id, chapter.id));
    return c.body(null, 204);
  })
  .put("/chapters/:id/body", async (c) => {
    const { body, baseVersion } = await readBody(c, z.object({ body: Body, baseVersion: z.number().int() }));
    const db = getDb(c.env);
    const chapter = await ownChapter(db, c.req.param("id"), c.var.user.id);
    const current = (await db.query.chapterBodies.findFirst({ where: eq(chapterBodies.chapterId, chapter.id) }))!;
    // 内容没变就不升版本。请求成功但响应丢了、客户端重试时也走这里
    if (current.draft === body) return c.json({ version: chapter.version, wordCount: chapter.wordCount });

    const lost = async () => {
      const [latest] = await db
        .select({ version: chapters.version, wordCount: chapters.wordCount, draft: chapterBodies.draft })
        .from(chapters)
        .innerJoin(chapterBodies, eq(chapterBodies.chapterId, chapters.id))
        .where(eq(chapters.id, chapter.id));
      // 抢先存进去的就是同一份内容，不算冲突
      if (latest!.draft === body) return c.json({ version: latest!.version, wordCount: latest!.wordCount });
      throw new ApiError(409, "version_conflict", "这一章在别处有更新", { version: latest!.version, draft: latest!.draft });
    };
    if (chapter.version !== baseVersion) return lost();

    const now = Date.now();
    const words = countProse(body);
    const atBase = exists(
      db.select({ one: sql`1` }).from(chapters).where(and(eq(chapters.id, chapter.id), eq(chapters.version, baseVersion))),
    );
    // 批处理是一个事务。先按旧版本号写正文，再升版本号；版本已被别人升过时两条都不生效
    const [written] = await db.batch([
      db.update(chapterBodies).set({ draft: body }).where(and(eq(chapterBodies.chapterId, chapter.id), atBase)),
      db
        .update(chapters)
        .set({ version: baseVersion + 1, wordCount: words, updatedAt: now })
        .where(and(eq(chapters.id, chapter.id), eq(chapters.version, baseVersion))),
      db.update(novels).set({ updatedAt: now }).where(eq(novels.id, chapter.novelId)),
    ]);
    if (written.meta.changes === 0) return lost();

    // 把改动前的内容存一份：隔一段时间存一次；一下子少了很多字时立刻存
    if (current.draft) {
      const removed = chapter.wordCount - words;
      const bigCut = removed > 200 && removed > chapter.wordCount * 0.3;
      const last = await db.query.chapterSnapshots.findFirst({
        where: eq(chapterSnapshots.chapterId, chapter.id),
        orderBy: desc(chapterSnapshots.createdAt),
        columns: { createdAt: true },
      });
      if (bigCut || !last || now - last.createdAt > AUTO_SNAPSHOT_INTERVAL) {
        await db.batch([
          db.insert(chapterSnapshots).values(snapshotRow(chapter.id, "auto", current.draft)),
          trimSnapshots(db, chapter.id),
        ]);
      }
    }
    return c.json({ version: baseVersion + 1, wordCount: words });
  })
  .post("/chapters/:id/publish", async (c) => {
    const { version } = await readBody(c, z.object({ version: z.number().int() }));
    const db = getDb(c.env);
    const chapter = await ownChapter(db, c.req.param("id"), c.var.user.id);
    const { draft } = (await db.query.chapterBodies.findFirst({ where: eq(chapterBodies.chapterId, chapter.id) }))!;
    if (chapter.version !== version) throw new ApiError(409, "version_conflict", "这一章在别处有更新，请先处理再发布");
    if (!draft.trim()) throw new ApiError(400, "empty_chapter", "这一章还没有内容");
    const novel = await db.query.novels.findFirst({ where: eq(novels.id, chapter.novelId), columns: { blockedAt: true } });
    if (novel?.blockedAt) throw new ApiError(403, "novel_blocked", "这部作品被管理员撤下了，暂时不能发布。草稿不受影响");
    const now = Date.now();
    const atVersion = and(eq(chapters.id, chapter.id), eq(chapters.version, version));
    const [published] = await db.batch([
      db
        .update(chapterBodies)
        .set({ published: draft })
        .where(and(eq(chapterBodies.chapterId, chapter.id), exists(db.select({ one: sql`1` }).from(chapters).where(atVersion)))),
      db
        .update(chapters)
        .set({
          // 重新发布不改变首次发布时间
          publishedAt: chapter.publishedAt ?? now,
          publishedVersion: version,
          publishedTitle: chapter.title,
          publishedWordCount: chapter.wordCount,
        })
        .where(atVersion),
    ]);
    if (published.meta.changes === 0) throw new ApiError(409, "version_conflict", "这一章在别处有更新，请先处理再发布");
    await db.insert(chapterSnapshots).values(snapshotRow(chapter.id, "publish", draft));
    return c.json({ publishedAt: chapter.publishedAt ?? now, publishedVersion: version });
  })
  .delete("/chapters/:id/publish", async (c) => {
    const db = getDb(c.env);
    const chapter = await ownChapter(db, c.req.param("id"), c.var.user.id);
    await db.batch([
      db.update(chapterBodies).set({ published: null }).where(eq(chapterBodies.chapterId, chapter.id)),
      db
        .update(chapters)
        .set({ publishedAt: null, publishedVersion: null, publishedTitle: null, publishedWordCount: null })
        .where(eq(chapters.id, chapter.id)),
    ]);
    return c.body(null, 204);
  })
  .get("/chapters/:id/snapshots", async (c) => {
    const db = getDb(c.env);
    const chapter = await ownChapter(db, c.req.param("id"), c.var.user.id);
    const rows = await db
      .select({
        id: chapterSnapshots.id,
        reason: chapterSnapshots.reason,
        wordCount: chapterSnapshots.wordCount,
        createdAt: chapterSnapshots.createdAt,
      })
      .from(chapterSnapshots)
      .where(eq(chapterSnapshots.chapterId, chapter.id))
      .orderBy(desc(chapterSnapshots.createdAt))
      .limit(200);
    return c.json(rows satisfies SnapshotMeta[]);
  })
  .post("/chapters/:id/snapshots", async (c) => {
    const { body, reason } = await readBody(
      c,
      z.object({ body: Body, reason: z.enum(["before-ai", "conflict", "restore"]) }),
    );
    const db = getDb(c.env);
    const chapter = await ownChapter(db, c.req.param("id"), c.var.user.id);
    const row = snapshotRow(chapter.id, reason, body);
    if (body.trim()) await db.batch([db.insert(chapterSnapshots).values(row), trimSnapshots(db, chapter.id)]);
    return c.json({ id: row.id }, 201);
  })
  .get("/chapters/:id/snapshots/:snapshotId", async (c) => {
    const db = getDb(c.env);
    const chapter = await ownChapter(db, c.req.param("id"), c.var.user.id);
    const row = await db.query.chapterSnapshots.findFirst({
      where: and(eq(chapterSnapshots.id, c.req.param("snapshotId")), eq(chapterSnapshots.chapterId, chapter.id)),
    });
    if (!row) throw notFound("这份快照");
    return c.json({ body: row.body });
  });
