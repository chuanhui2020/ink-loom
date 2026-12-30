import { type BibleEntry, type ChapterBrief, type ChapterMeta, type ContextCoverage, type ModelCaps, pausedSummary, type Volume } from "../../shared/types";

export type Check = { key: string; text: string; fix?: "summaries" | "segmented" | "bible" | "story" | "context" };

export const mentioned = (entry: BibleEntry, text: string) => [entry.name, ...entry.aliases].some((n) => n.trim() && text.includes(n.trim()));
export const lacksSummary = (c: ChapterMeta) => c.wordCount > 0 && !c.summary.trim();
export const staleSummary = (c: ChapterMeta) => !!c.summary.trim() && c.summaryVersion !== null && c.version > c.summaryVersion;
/** 该由模型写的：还没有的，和过期了但作者没改过的。作者改过的只提醒 */
export const wantsSummary = (c: ChapterMeta) => lacksSummary(c) || (c.wordCount > 0 && staleSummary(c) && !c.summaryEdited);
/** 目录改变时暂停使用旧卷摘要。章摘要改动只提醒作者复核。 */
export const staleVolume = (v: Volume, chapters: ChapterMeta[]) =>
  !!v.summary.trim() && (v.summaryOrderChanged || chapters.some((c) => c.volumeId === v.id && c.summaryAt !== null && c.summaryAt > (v.summaryAt ?? 0)));
export const canSummarizeVolume = (v: Volume, chapters: ChapterMeta[]) =>
  chapters.some((c) => c.volumeId === v.id && !!c.summary.trim() && !pausedSummary(c));

type History = { earlier: ChapterMeta[]; volumes: Volume[]; coverage?: ContextCoverage; excludes?: string[] };

export const outdatedNotice = (titles: string[]) =>
  `${titles.slice(0, 2).map((t) => `《${t}》`).join("")}${titles.length > 2 ? `等 ${titles.length} 章` : ""}的正文改过，旧稿自动提取的故事变化已暂停使用。可在“前情”里核对。`;

export const partialPinNotice = (title: string) =>
  `预算不足，已钉住的${title.replace(/（结尾部分）$/, "")}只能带上结尾。`;

/** 生成单的提醒和“一键更新”用同一范围。主动排除的材料不为本章另花一次摘要费用。 */
export function summaryScope({ earlier, volumes, coverage, excludes }: History) {
  const skip = new Set(excludes);
  const written = earlier.filter((c) => c.wordCount > 0);
  const past = coverage ? written.filter((c) => !coverage.fullChapters.includes(c.id)) : written.slice(0, -1);
  // 手写卷摘要可直接概括没有章摘要的旧章。自动卷摘要只读章摘要，无法覆盖缺失的章节。
  const included = new Set(coverage?.includedVolumes);
  const manual = new Map(volumes.filter((v) => included.has(v.id) && v.summaryEdited && !staleVolume(v, earlier))
    .map((v) => [v.id, v.summaryAt]));
  return {
    chapters: past.filter((c) => {
      if (skip.has(`volume:${c.volumeId}`) || skip.has(`summary:${c.id}`) || skip.has(`previous:${c.id}`)) return false;
      const at = manual.get(c.volumeId);
      return at == null || c.updatedAt > at;
    }),
    volumes: volumes.filter((v) => !skip.has(`volume:${v.id}`)),
  };
}

/** 生成前的提醒。只提醒，不拦着 */
export function checkBrief(input: History & {
  brief: ChapterBrief; defaultWords: number; bible: BibleEntry[]; caps: ModelCaps | null; segmented: boolean;
}): Check[] {
  const { brief, earlier, bible, caps } = input;
  const points = brief.points.map((p) => p.trim()).filter(Boolean);
  if (!points.length) return [];
  const checks: Check[] = [];
  const words = brief.targetWords ?? input.defaultWords;
  const each = Math.round(words / points.length);
  if (points.length < 3) checks.push({ key: "few", text: `只有 ${points.length} 条要点，剩下的情节模型会自己编。一般写 3 到 8 条。` });
  else if (each < 200) checks.push({ key: "crowded", text: `${points.length} 条要点只写 ${words} 字，每条不到 ${Math.ceil(each / 50) * 50} 字，会写得很赶。加字数，或拆成两章。` });
  if (points.length >= 3 && each > 1200) checks.push({ key: "thin", text: `每条要点要撑起约 ${each} 字，容易注水。多写几条要点会更好。` });
  const short = points.filter((p) => p.length < 6).length;
  if (short) checks.push({ key: "short", text: `有 ${short} 条要点太短。写清楚谁做了什么、结果怎样。` });
  if (!brief.ending.trim()) checks.push({ key: "ending", text: "没写章末停在哪，模型会自己找地方收尾。" });

  const missingPins = input.coverage?.missingPins ?? [];
  if (missingPins.length) checks.push({ key: "pins", text: `预算放不下已钉住的${missingPins.join("、")}。`, fix: "context" });
  if (input.coverage?.inactivePins) checks.push({
    key: "inactivePins", text: `本章钉住的 ${input.coverage.inactivePins} 项已不在候选材料里，本次不会带上。`, fix: "context",
  });
  if (input.coverage?.partialPin) checks.push({ key: "partialPin", text: partialPinNotice(input.coverage.partialPin), fix: "context" });
  if (input.coverage?.outdatedStory?.length) checks.push({ key: "changes", text: outdatedNotice(input.coverage.outdatedStory), fix: "story" });
  const { chapters: past, volumes } = summaryScope(input);
  const missing = past.filter(lacksSummary).length;
  const stale = past.filter((c) => staleSummary(c) && !c.summaryEdited).length;
  const old = volumes.filter((v) => staleVolume(v, earlier) && earlier.some((c) => c.volumeId === v.id));
  const oldVolumes = old.filter((v) => !v.summaryEdited && canSummarizeVolume(v, earlier)).length;
  const moved = old.filter((v) => v.summaryOrderChanged);
  if (moved.length) checks.push({
    key: "order", text: `${moved.map((v) => `《${v.title}》`).slice(0, 3).join("")}${moved.length > 3 ? `等 ${moved.length} 卷` : ""}的目录变了或有章摘要被移除。确认或重写前，旧卷摘要不会发给模型。`,
    fix: "story",
  });
  const gaps = [missing && `${missing} 章没有摘要`, stale && `${stale} 章写完摘要后又改过`, oldVolumes && `${oldVolumes} 卷的卷摘要过时了`].filter(Boolean);
  if (gaps.length) checks.push({ key: "summaries", text: `前面有 ${gaps.join("，")}。模型了解的前情会不全或不准。`, fix: "summaries" });
  const edited = [...past.filter((c) => staleSummary(c) && c.summaryEdited), ...old.filter((v) => v.summaryEdited && !v.summaryOrderChanged)].map((x) => `《${x.title}》`);
  if (edited.length) checks.push({ key: "edited", text: `${edited.slice(0, 3).join("")}${edited.length > 3 ? `等 ${edited.length} 处` : ""}的摘要你改过，之后内容又变了，看看还准不准。`, fix: "story" });
  const text = [...points, brief.ending, brief.extra].join("\n");
  const blank = bible.filter((e) => ((e.kind === "character" && brief.characters.includes(e.id)) || mentioned(e, text)) && !e.content.trim());
  if (blank.length) checks.push({ key: "blank", text: `${blank.map((e) => e.name).join("、")}还没有设定内容。`, fix: "bible" });
  if (caps && !input.segmented && words * 1.4 > caps.maxOutput * (caps.thinking === "none" ? 1 : 0.6)) {
    checks.push({ key: "limit", text: `这个模型一次最多输出 ${caps.maxOutput.toLocaleString("zh-CN")} token，写 ${words} 字可能会被截断。建议按要点逐段写。`, fix: "segmented" });
  }
  return checks;
}

/** 从模型输出里取出一条条要点 */
export const parsePoints = (text: string): string[] =>
  text.split("\n").map((l) => l.replace(/^\s*(?:[-*•·]|\d+[.、)）])\s*/, "").trim()).filter(Boolean);
