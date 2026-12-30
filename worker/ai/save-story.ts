import { and, asc, eq, lt, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { StoryChange } from "../../shared/types";
import type { Db } from "../lib";
import { chapters, chapterStory, volumes } from "../schema";
import type { StoryRow } from "./story";

/** 与 gather 的回放顺序一致。在写入语句内重新核对，新增或改动后面的章节不影响本次提取。 */
export function sameStoryHistory(db: Db, chapterId: string, history: string) {
  const target = alias(chapters, "target");
  const volume = alias(volumes, "target_volume");
  const earlier = db.select({ id: chapters.id, version: chapters.version, revision: chapterStory.revision })
    .from(target).innerJoin(volume, eq(volume.id, target.volumeId))
    .innerJoin(volumes, eq(volumes.novelId, target.novelId))
    .innerJoin(chapters, eq(chapters.volumeId, volumes.id))
    .innerJoin(chapterStory, eq(chapterStory.chapterId, chapters.id))
    .where(and(eq(target.id, chapterId), or(lt(volumes.position, volume.position),
      and(eq(volumes.id, volume.id), lt(chapters.position, target.position)))))
    .orderBy(asc(volumes.position), asc(chapters.position)).as("earlier");
  return sql`(select json_group_array(json_array(${earlier.id}, ${earlier.version}, ${earlier.revision})) from ${earlier}) = ${history}`;
}

/** 比较读到的版本再写入。作者在生成期间编辑过，就保留作者的版本。 */
export function saveChanges(db: Db, previous: Pick<StoryRow, "chapterId" | "revision">, changes: StoryChange[], condition: SQL = sql`1`) {
  const revision = previous.revision + 1;
  return db.insert(chapterStory)
    .select(sql`select ${previous.chapterId}, ${revision}, ${JSON.stringify(changes)} where ${condition}`)
    .onConflictDoUpdate({
      target: chapterStory.chapterId,
      set: { revision, changes: sql`excluded.changes` },
      setWhere: eq(chapterStory.revision, previous.revision),
    });
}
