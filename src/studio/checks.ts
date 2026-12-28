import type { BibleEntry, ChapterBrief, ChapterMeta, ModelCaps } from "../../shared/types";

export type Check = { key: string; text: string; fix?: "summaries" | "segmented" | "bible" };

export const mentioned = (entry: BibleEntry, text: string) => [entry.name, ...entry.aliases].some((n) => n.trim() && text.includes(n.trim()));
export const lacksSummary = (c: ChapterMeta) => c.wordCount > 0 && !c.summary.trim();
export const staleSummary = (c: ChapterMeta) => !!c.summary.trim() && c.summaryVersion !== null && c.version > c.summaryVersion;

/** 生成前的提醒。只提醒，不拦着 */
export function checkBrief(input: {
  brief: ChapterBrief; defaultWords: number; earlier: ChapterMeta[]; bible: BibleEntry[]; caps: ModelCaps | null; segmented: boolean;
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

  // 上一章会整章带上，更早的靠摘要
  const missing = earlier.filter((c) => c.wordCount > 0).slice(0, -1).filter(lacksSummary);
  if (missing.length) checks.push({ key: "summaries", text: `前面有 ${missing.length} 章没有摘要，模型不知道那几章写了什么。`, fix: "summaries" });
  const text = [...points, brief.ending, brief.extra].join("\n");
  const blank = bible.filter((e) => (brief.characters.includes(e.id) || mentioned(e, text)) && !e.content.trim());
  if (blank.length) checks.push({ key: "blank", text: `${blank.map((e) => e.name).join("、")}还没有设定内容。`, fix: "bible" });
  if (caps && !input.segmented && words * 1.4 > caps.maxOutput * (caps.thinking === "none" ? 1 : 0.6)) {
    checks.push({ key: "limit", text: `这个模型一次最多输出 ${caps.maxOutput.toLocaleString("zh-CN")} token，写 ${words} 字可能会被截断。建议按要点逐段写。`, fix: "segmented" });
  }
  return checks;
}

/** 从模型输出里取出一条条要点 */
export const parsePoints = (text: string): string[] =>
  text.split("\n").map((l) => l.replace(/^\s*(?:[-*•·]|\d+[.、)）])\s*/, "").trim()).filter(Boolean);
