import { and, asc, desc, eq, gt, inArray, isNotNull, lt, or, sql } from "drizzle-orm";
import { type AuthorSettings, DEFAULT_AUTHOR_SETTINGS, EMPTY_BRIEF, pausedSummary } from "../../shared/types";
import { ApiError, type Db, notFound } from "../lib";
import { fullSettings } from "../routes/novels";
import { authorSettings, bibleEntries, chapterBodies, chapters, chapterStory, novels, volumes } from "../schema";
import type { ContextSource } from "./context";
import { storyAt, type StoryRow } from "./story";

function fullAuthorSettings(saved?: Partial<AuthorSettings> | null) {
  const { contextBudget, recentChapters, templates } = { ...DEFAULT_AUTHOR_SETTINGS, ...saved };
  return { contextBudget, recentChapters, templates };
}

export async function loadAuthorSettings(db: Db, authorId: string) {
  const row = await db.query.authorSettings.findFirst({ where: eq(authorSettings.authorId, authorId) });
  return fullAuthorSettings(row?.settings);
}

export function storyRows(db: Db, novelId: string) {
  return db.select({ chapterId: chapterStory.chapterId, changes: chapterStory.changes, revision: chapterStory.revision })
    .from(chapterStory).innerJoin(chapters, eq(chapters.id, chapterStory.chapterId)).where(eq(chapters.novelId, novelId));
}

/** 读出某一章生成时可能用到的全部材料 */
export async function gather(db: Db, chapterId: string, authorId: string, purpose: "generation" | "summary" = "generation") {
  const summary = purpose === "summary";
  // 先定位到本书目录中的一处，正文、版本号和故事记录要在同一个批次读取。
  const [at] = await db
    .select({
      novelId: novels.id, volumeId: volumes.id, volumePosition: volumes.position, position: chapters.position,
      preferences: authorSettings.settings,
    })
    .from(chapters)
    .innerJoin(novels, eq(novels.id, chapters.novelId))
    .innerJoin(volumes, eq(volumes.id, chapters.volumeId))
    .leftJoin(authorSettings, eq(authorSettings.authorId, novels.authorId))
    .where(and(eq(chapters.id, chapterId), eq(novels.authorId, authorId)));
  if (!at) throw notFound("这一章");

  const author = fullAuthorSettings(at.preferences);
  const before = or(
    lt(volumes.position, at.volumePosition),
    and(eq(chapters.volumeId, at.volumeId), lt(chapters.position, at.position)),
  );
  // 先按目录逆序选最近的非空章，再查它们的正文，避免给所有前章联查正文。
  const recentIds = db.select({ id: chapters.id }).from(volumes).innerJoin(chapters, eq(chapters.volumeId, volumes.id))
    .where(and(eq(volumes.novelId, at.novelId), before, gt(chapters.wordCount, 0)))
    .orderBy(desc(volumes.position), desc(chapters.position)).limit(author.recentChapters);
  // 在数据库里按目录截到目标章。已有卷摘要的前卷不回传章摘要，写摘要时只需人物名单和故事变化。
  // 跨卷移动后旧摘要可能包含后文。确认或重写前只取现有各章的摘要。
  const sameOrder = eq(volumes.summaryOrderVersion, volumes.orderVersion);
  const earlier = db.select({
    id: volumes.id, title: volumes.title, summary: sql<string>`case when ${sameOrder} then ${volumes.summary} else '' end`,
  }).from(volumes)
    .where(and(eq(volumes.novelId, at.novelId), lt(volumes.position, at.volumePosition))).orderBy(asc(volumes.position));
  const [[row], rows, chaps, bible, vols = []] = await db.batch([
    // D1 批处理按列名返回，只选需要的字段，避免卷和章的同名列互相覆盖。
    db.select({
      chapter: {
        title: chapters.title, position: chapters.position, version: chapters.version, brief: chapters.brief,
        summary: chapters.summary, summaryAt: chapters.summaryAt, summaryVersion: chapters.summaryVersion, summaryEdited: chapters.summaryEdited,
      },
      novel: { id: novels.id, settings: novels.settings },
      volume: {
        id: chapters.volumeId, title: sql<string>`${volumes.title}`.as("volume_title"),
        position: sql<number>`${volumes.position}`.as("volume_position"), outline: volumes.outline,
      },
    })
      .from(chapters)
      .innerJoin(novels, eq(novels.id, chapters.novelId))
      .innerJoin(volumes, eq(volumes.id, chapters.volumeId))
      .where(and(eq(chapters.id, chapterId), eq(novels.authorId, authorId))),
    db.select({ id: chapterBodies.chapterId, body: chapterBodies.draft }).from(chapterBodies)
      .where(summary ? eq(chapterBodies.chapterId, chapterId) : inArray(chapterBodies.chapterId, recentIds)),
    db
      .select({
        id: chapters.id, title: chapters.title, volumeId: chapters.volumeId, wordCount: chapters.wordCount, version: chapters.version, story: chapterStory,
        summaryVersion: chapters.summaryVersion, summaryEdited: chapters.summaryEdited,
        // 老数据可能没记 summaryAt，照常取章摘要，由 earlierSummaries 判断是否有可用的卷摘要。
        summary: summary ? sql<string>`''` : sql<string>`case when ${chapters.volumeId} = ${at.volumeId}
          or not (${sameOrder}) or ${volumes.summaryAt} is null or ${volumes.summary} = '' then ${chapters.summary} else '' end`,
      })
      .from(volumes).innerJoin(chapters, eq(chapters.volumeId, volumes.id))
      .leftJoin(chapterStory, eq(chapterStory.chapterId, chapters.id))
      .where(and(eq(volumes.novelId, at.novelId), summary ? or(before, eq(chapters.id, chapterId)) : before,
        summary ? isNotNull(chapterStory.chapterId) : undefined))
      .orderBy(asc(volumes.position), asc(chapters.position)),
    db.select({
      id: bibleEntries.id, kind: bibleEntries.kind, name: bibleEntries.name, aliases: bibleEntries.aliases,
      pinned: bibleEntries.pinned, updatedAt: bibleEntries.updatedAt, content: summary ? sql<string>`''` : bibleEntries.content,
    }).from(bibleEntries).where(and(eq(bibleEntries.novelId, at.novelId), summary ? eq(bibleEntries.kind, "character") : undefined))
      .orderBy(asc(bibleEntries.createdAt)),
    ...(summary ? [] : [earlier]),
  ]);
  if (!row) throw notFound("这一章");
  const { chapter, novel, volume } = row;
  if (volume.id !== at.volumeId || volume.position !== at.volumePosition || chapter.position !== at.position) {
    throw new ApiError(409, "chapter_moved", "目录刚刚调整过，请重新查看发送内容后再试");
  }
  const changes: StoryRow[] = [];
  const byVolume = new Map<string, ContextSource["earlierChapters"]>();
  const written: NonNullable<ContextSource["written"]> = [];
  let current: StoryRow = { chapterId, revision: 0, changes: [] };
  for (const ch of chaps) {
    if (ch.id === chapterId) {
      if (ch.story) current = ch.story;
      continue;
    }
    if (ch.story) changes.push(ch.story);
    if (!summary && ch.wordCount > 0) written.push({ id: ch.id, volumeId: ch.volumeId, title: ch.title, version: ch.version });
    if (!ch.summary.trim() || pausedSummary(ch)) continue;
    const list = byVolume.get(ch.volumeId) ?? [];
    list.push({ id: ch.id, title: ch.title, summary: ch.summary });
    byVolume.set(ch.volumeId, list);
  }

  // IN 查询的返回顺序不能当作故事顺序。
  const recent = written.slice(-author.recentChapters);
  const bodies = new Map(rows.map((r) => [r.id, r.body]));

  const source: ContextSource = {
    settings: fullSettings(novel.settings),
    author,
    chapterTitle: chapter.title,
    brief: { ...EMPTY_BRIEF, ...chapter.brief },
    volume: { title: volume.title, outline: volume.outline },
    bible,
    story: storyAt(chaps, changes, new Set(bible.filter((e) => e.kind === "character").map((e) => e.id))),
    earlierVolumes: vols.map((v) => ({ ...v, chapters: byVolume.get(v.id) ?? [] })),
    earlierChapters: byVolume.get(volume.id) ?? [],
    recent: recent.map(({ id, title }) => ({ id, title, body: bodies.get(id) ?? "" })),
    written,
  };
  // 提取期间，作者可能重排章节或更正前章状态。只记录参与回放的章和版本，不复制内容。
  const history = summary ? JSON.stringify(chaps.filter((ch) => ch.id !== chapterId && ch.story)
    .map((ch) => [ch.id, ch.version, ch.story!.revision])) : undefined;
  return { source, chapter, novel, volume, current, history, draft: bodies.get(chapterId) ?? "" };
}
