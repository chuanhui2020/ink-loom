import { and, inArray, or, sql } from "drizzle-orm";
import { passageCollector, termsFrom, type Recall } from "../ai/recall";
import type { Db } from "../lib";
import { chapterBodies, chapters } from "../schema";

type Plan = Pick<Recall, "chapters" | "names" | "maxTokens">;
type Read = (ids: string[], terms: string[]) => PromiseLike<{ id: string; body: string; version: number }[]>;

/** 只对通过关键词筛选的正文核对版本，同一条查询读取版本和内容。 */
export function passageQuery(db: Db, ids: string[], terms: string[]) {
  // 粗筛时两边都略去星号和转义符。即使关键词跨了粗体也能命中，字面符号由段落解析器复核。
  // 子查询只产生一行，避免每个关键词都对同一章重新做 replace。
  const needles = new Set(terms.map((term) => term.replace(/[\\*]/g, "")));
  const checks = [...needles].map((term) => term
    ? sql`instr(plain, ${term}) > 0`
    : sql`(instr(${chapterBodies.draft}, '*') > 0 or instr(${chapterBodies.draft}, char(92)) > 0)`);
  // 最多 72 个词。子查询内一长串 OR 会触及 D1 的表达式深度上限，分组后仍只发一次查询。
  const groups = [];
  for (let i = 0; i < checks.length; i += 8) groups.push(or(...checks.slice(i, i + 8)));
  const match = groups.length ? sql`exists (
    select 1 from (select replace(replace(${chapterBodies.draft}, '*', ''), char(92), '') as plain limit 1)
    where ${or(...groups)}
  )` : undefined;
  const version = sql<number>`(select ${chapters.version} from ${chapters} where ${chapters.id} = ${chapterBodies.chapterId})`.as("version");
  return db.select({ id: chapterBodies.chapterId, body: chapterBodies.draft, version })
    .from(chapterBodies).where(and(inArray(chapterBodies.chapterId, ids), match));
}

export function findPassages(db: Db, plan: Plan, keywords: string, signal: AbortSignal) {
  return scanPassages(plan, keywords, signal, (ids, terms) => passageQuery(db, ids, terms));
}

/** 只读取任务创建时已通过作者和作品校验、排在本章前的草稿。逐批释放正文。 */
export async function scanPassages(plan: Plan, keywords: string, signal: AbortSignal, read: Read) {
  const collector = passageCollector(termsFrom(keywords, plan.names), plan.maxTokens);
  for (let i = 0; i < plan.chapters.length && !collector.full(); i += 16) {
    signal.throwIfAborted();
    const group = plan.chapters.slice(i, i + 16);
    const rows = await read(group.map((c) => c.id), collector.remaining());
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const chapter of group) {
      if (collector.full()) break;
      const row = byId.get(chapter.id);
      if (row && row.version === chapter.version) collector.scan(chapter, row.body);
    }
  }
  return collector.select();
}
