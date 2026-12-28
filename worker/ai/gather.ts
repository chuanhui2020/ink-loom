import { and, asc, eq } from "drizzle-orm";
import { DEFAULT_AUTHOR_SETTINGS, EMPTY_BRIEF } from "../../shared/types";
import type { Db } from "../lib";
import { notFound } from "../lib";
import { fullSettings } from "../routes/novels";
import { authorSettings, bibleEntries, chapterBodies, chapters, novels, volumes } from "../schema";
import type { ContextSource } from "./context";

export async function loadAuthorSettings(db: Db, authorId: string) {
  const row = await db.query.authorSettings.findFirst({ where: eq(authorSettings.authorId, authorId) });
  const { contextBudget, templates } = { ...DEFAULT_AUTHOR_SETTINGS, ...row?.settings };
  return { contextBudget, templates };
}

/** 读出某一章生成时可能用到的全部材料 */
export async function gather(db: Db, chapterId: string, authorId: string) {
  const [row] = await db
    .select({ chapter: chapters, novel: novels, volume: volumes })
    .from(chapters)
    .innerJoin(novels, eq(novels.id, chapters.novelId))
    .innerJoin(volumes, eq(volumes.id, chapters.volumeId))
    .where(and(eq(chapters.id, chapterId), eq(novels.authorId, authorId)));
  if (!row) throw notFound("这一章");
  const { chapter, novel, volume } = row;

  const [vols, chaps, bible] = await db.batch([
    db.select({ id: volumes.id, title: volumes.title, summary: volumes.summary }).from(volumes).where(eq(volumes.novelId, novel.id)).orderBy(asc(volumes.position)),
    db
      .select({ id: chapters.id, title: chapters.title, volumeId: chapters.volumeId, summary: chapters.summary, wordCount: chapters.wordCount })
      .from(chapters)
      .where(eq(chapters.novelId, novel.id))
      .orderBy(asc(chapters.position)),
    db.select().from(bibleEntries).where(eq(bibleEntries.novelId, novel.id)).orderBy(asc(bibleEntries.createdAt)),
  ]);
  const ordered = vols.flatMap((v) => chaps.filter((c) => c.volumeId === v.id));
  const at = ordered.findIndex((c) => c.id === chapterId);
  const before = ordered.slice(0, at);
  const volumeAt = vols.findIndex((v) => v.id === volume.id);
  const withSummary = (list: typeof before) => list.filter((c) => c.summary.trim()).map((c) => ({ id: c.id, title: c.title, summary: c.summary }));

  // 上一章指前面最近的、写了东西的那一章
  const previousMeta = [...before].reverse().find((c) => c.wordCount > 0);
  const previousBody = previousMeta && (await db.query.chapterBodies.findFirst({ where: eq(chapterBodies.chapterId, previousMeta.id), columns: { draft: true } }));

  const source: ContextSource = {
    settings: fullSettings(novel.settings),
    author: await loadAuthorSettings(db, authorId),
    chapterTitle: chapter.title,
    brief: { ...EMPTY_BRIEF, ...chapter.brief },
    volume: { title: volume.title, outline: volume.outline },
    bible,
    earlierVolumes: vols.slice(0, volumeAt).map((v) => ({ ...v, chapters: withSummary(before.filter((c) => c.volumeId === v.id)) })),
    earlierChapters: withSummary(before.filter((c) => c.volumeId === volume.id)),
    previous: previousMeta ? { id: previousMeta.id, title: previousMeta.title, body: previousBody?.draft ?? "" } : null,
  };
  return { source, chapter, novel, volume };
}
