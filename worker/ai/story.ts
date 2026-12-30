import { z } from "zod";
import { staleChange, type StoryChange, type StoryThread } from "../../shared/types";

export type StoryRow = { chapterId: string; revision: number; changes: StoryChange[] };
type Chapter = { id: string; title: string; version: number };

/** 只回放传进来的章节。顺序由目录决定，和摘要生成时间、发布时间无关。 */
export function storyAt(chapters: Chapter[], rows: StoryRow[], people: Set<string>) {
  const byChapter = new Map(rows.map((row) => [row.chapterId, row]));
  const characters = new Map<string, { chapterTitle: string; text: string }>();
  const open = new Map<string, StoryThread>();
  const outdated: Pick<Chapter, "id" | "title">[] = [];
  for (const chapter of chapters) {
    const row = byChapter.get(chapter.id);
    if (!row) continue;
    let stale = false;
    for (const change of row.changes) {
      if (change.removed) continue;
      if (change.kind === "character" && !people.has(change.ref)) continue;
      if (change.kind === "resolve" && !open.has(change.ref)) continue;
      // 旧稿的自动记录留给作者核对，也不能把更早的状态误当作人物现状。
      if (staleChange(change, chapter.version)) {
        stale = true;
        if (change.kind === "character") characters.delete(change.ref);
        continue;
      }
      if (change.kind === "character") characters.set(change.ref, { chapterTitle: chapter.title, text: change.text });
      if (change.kind === "plant") open.set(change.id, { id: change.id, chapterId: chapter.id, chapterTitle: chapter.title, revision: row.revision, text: change.text });
      if (change.kind === "resolve") open.delete(change.ref);
    }
    if (stale) outdated.push({ id: chapter.id, title: chapter.title });
  }
  return { characters, open: [...open.values()], outdated };
}

export const STORY_MARK = "【故事变化】";
const description = z.string().trim().min(1).max(500);
const identifier = z.string().trim().min(1).max(64);
const extraction = z.object({
  characters: z.array(z.object({ id: identifier, text: description })).max(50),
  // 兼容只输出描述的模型。重写同一章时优先用编号关联，允许描述变化。
  planted: z.array(z.union([description, z.object({ id: z.string().trim().max(64).nullish(), text: description })])).max(30),
  resolved: z.array(identifier).max(50),
});

export type StoryInput = {
  previous: StoryRow;
  characterIds: string[];
  threadIds: string[];
};

const unfence = (text: string) => text.trim().replace(/^```(?:json|text|markdown)?\s*/i, "").replace(/\s*```$/, "").trim();

/** 有些模型把整份回答包进 JSON，或者漏掉分隔符。只取能独立辨认的文字摘要。 */
function summaryText(raw: string) {
  const text = unfence(raw)
    .replace(/^(?:#{1,6}[ \t]*)?(?:\*\*)?(?:【(?:章节|本章)?摘要】|(?:章节|本章)?摘要(?=[:：\r\n*]|$))[ \t*：:]*/, "").trim();
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      const data = JSON.parse(text);
      const summary = data.summary ?? data["摘要"];
      return typeof summary === "string" ? summary.trim() : "";
    } catch { return ""; }
  }
  return text.split(/```|(?:^|\n)[ \t]*(?:\{|[#* ]*故事变化[ *：:]*(?:\r?\n|$))|\{\s*"?(?:characters|planted|resolved|summary)"?\s*:/i, 1)[0]!.trim();
}

/** 独立解析分隔符后的 JSON。输出不完整时仍可用前面的摘要，也不清空已有记录。 */
export function parseSummary(raw: string, input?: StoryInput) {
  // 完整 JSON 里即使含有分隔符字样，也只按摘要字段读取。
  const answer = unfence(raw);
  if (answer.startsWith("{") || answer.startsWith("[")) return { summary: summaryText(answer) };
  const at = raw.indexOf(STORY_MARK);
  const summary = summaryText(at < 0 ? raw : raw.slice(0, at).replace(/(?:^|\n)[ \t#*]*$/, ""));
  if (!input || at < 0 || !summary) return { summary };
  // 有些模型给分隔符加了小标题、粗体或冒号。只容忍排版差异，数据仍按完整 JSON 校验。
  const section = unfence(raw.slice(at + STORY_MARK.length).replace(/^[ \t*：:]+/, ""));
  let value: unknown;
  try { value = JSON.parse(section); } catch { return { summary }; }
  const result = extraction.safeParse(value);
  if (!result.success) return { summary };

  const previous = input.previous.changes;
  const changes = previous.filter((c) => c.edited);
  function add(kind: StoryChange["kind"], ref: string, text: string) {
    const same = (c: StoryChange) => c.kind === kind && c.ref === ref;
    if (changes.some(same)) return;
    const id = previous.find(same)?.id ?? crypto.randomUUID();
    changes.push({ id, kind, ref, text, edited: false });
  }
  const seen = new Map<string, string>();
  for (const { id, text } of result.data.characters) {
    if (!input.characterIds.includes(id) || (seen.has(id) && seen.get(id) !== text)) return { summary };
    seen.set(id, text);
    add("character", id, text);
  }
  const plants = previous.filter((c) => c.kind === "plant");
  seen.clear();
  for (const item of result.data.planted) {
    const { id, text } = typeof item === "string" ? { id: "", text: item } : item;
    const old = id ? plants.find((c) => c.id === id) : plants.find((c) => c.ref === text || c.text === text);
    if (id && !old) return { summary };
    if (old) {
      if (seen.has(old.id) && seen.get(old.id) !== text) return { summary };
      seen.set(old.id, text);
    }
    if (!changes.some((c) => c.kind === "plant" && c.text === text)) add("plant", old?.ref ?? text, text);
  }
  for (const id of result.data.resolved) {
    if (!input.threadIds.includes(id)) return { summary };
    add("resolve", id, "");
  }
  return changes.length <= 500 ? { summary, changes } : { summary };
}
