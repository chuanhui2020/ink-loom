import { and, eq, isNull, lt, lte, or, sql, type SQL } from "drizzle-orm";
import type { StoryChange, SummaryResult } from "../../shared/types";
import { sameStoryHistory, saveChanges } from "../ai/save-story";
import type { StoryRow } from "../ai/story";
import type { Db } from "../lib";
import { chapters, chapterStory, volumes } from "../schema";

/** was 是发起时的摘要，老任务可能没有记录原文、时间或目录版本。 */
export type SummarySink<Story = { previous: Pick<StoryRow, "chapterId" | "revision"> }> =
  | { kind: "chapterSummary"; id: string; version: number; was?: string; wasAt?: number | null; story?: Story; history?: string }
  | { kind: "volumeSummary"; id: string; at?: number; was?: string; orderVersion?: number; lastSummaryAt?: number | null };

/** 确认和自动保存都只采用基于同一批章摘要的结果。删除章摘要另有目录版本保护。 */
export const sameChapterSummaries = (volumeId: string, last: number | null) =>
  sql`(select max(${chapters.summaryAt}) from ${chapters} where ${chapters.volumeId} = ${volumeId}) is ${last}`;

/** 放在同一个 batch 中，紧挨着任务收尾。changes() 取上一条写入影响的行数，区分生成和实际采用。 */
export function saveSummary(db: Db, sink: SummarySink, text: string, changes: StoryChange[] | undefined, once: SQL) {
  const outcome = (success: SummaryResult) =>
    sql<SummaryResult>`case when changes() = 1 then ${success} else 'skipped' end`;
  if (sink.kind === "volumeSummary") {
    const version = sink.orderVersion ?? 0;
    const write = db.update(volumes)
      .set({ summary: text, summaryEdited: false, summaryAt: sink.at, summaryOrderVersion: version })
      .where(and(
        eq(volumes.id, sink.id), once, eq(volumes.orderVersion, version),
        sink.lastSummaryAt === undefined ? undefined : sameChapterSummaries(sink.id, sink.lastSummaryAt),
        sink.was === undefined ? eq(volumes.summaryEdited, false) : or(
          eq(volumes.summary, sink.was),
          sink.at === undefined ? undefined : and(eq(volumes.summaryEdited, false), lt(volumes.summaryAt, sink.at)),
        ),
        sink.at === undefined ? undefined : or(isNull(volumes.summaryAt), lte(volumes.summaryAt, sink.at)),
      ));
    return { statements: [write], result: outcome("saved") };
  }

  // 前情变化后，旧任务可能先落下一份没有故事变化的自动摘要。
  // 只有这次提取有效，且本章记录与前情都没有再变化，才能用完整结果补上它。
  const unchanged = sink.history === undefined ? undefined : sameStoryHistory(db, sink.id, sink.history);
  const replacePartial = sink.story && changes && unchanged && and(
    eq(chapters.summaryEdited, false), eq(chapters.summaryVersion, sink.version),
    sql`coalesce((select ${chapterStory.revision} from ${chapterStory} where ${chapterStory.chapterId} = ${sink.id}), 0) = ${sink.story.previous.revision}`,
    unchanged,
  );
  // 作者清空摘要时 edited 也变回 false。原文和摘要时间一起核对，避免覆盖其他任务已采用的同文结果。
  const summaryAt = Date.now();
  const write = db.update(chapters)
    .set({ summary: text, summaryVersion: sink.version, summaryEdited: false, summaryAt })
    .where(and(
      eq(chapters.id, sink.id), once, eq(chapters.version, sink.version),
      sink.was === undefined ? eq(chapters.summaryEdited, false) : or(
        and(eq(chapters.summary, sink.was), sink.wasAt === undefined ? undefined : sql`${chapters.summaryAt} is ${sink.wasAt}`),
        and(eq(chapters.summaryEdited, false), lt(chapters.summaryVersion, sink.version)),
        replacePartial,
      ),
    ));
  if (!sink.story || !changes) {
    return { statements: [write], result: outcome(sink.story ? "invalid" : "budget") };
  }

  const versioned = changes.map((change) => change.edited ? change : { ...change, sourceVersion: sink.version });
  const story = saveChanges(db, sink.story.previous, versioned, and(sql`changes() = 1`, unchanged));
  const success: SummaryResult = changes.some((c) => !c.edited) ? "withChanges" : "noChanges";
  const result = sql<SummaryResult>`case
    when changes() = 1 then ${success}
    when exists (select 1 from ${chapters} where ${chapters.id} = ${sink.id} and ${chapters.summaryAt} = ${summaryAt}
      and ${chapters.summary} = ${text} and ${chapters.summaryEdited} = 0 and ${chapters.summaryVersion} = ${sink.version})
    then 'storyChanged' else 'skipped' end`;
  return { statements: [write, story], result };
}
